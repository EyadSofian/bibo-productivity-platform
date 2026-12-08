package store

import (
	"errors"
	"testing"
)

// aiDepartmentsDDL is the part of the AI service's schema (apps/ai/bibo_ai/db.py)
// the department reports read. IF NOT EXISTS keeps an installed AI schema intact.
const aiDepartmentsDDL = `
CREATE SCHEMA IF NOT EXISTS ai;
CREATE TABLE IF NOT EXISTS ai.odoo_employees (
    business_id uuid NOT NULL, odoo_id integer NOT NULL, name text NOT NULL,
    name_ar text NOT NULL DEFAULT '', work_email text NOT NULL DEFAULT '', private_email text NOT NULL DEFAULT '',
    job text NOT NULL DEFAULT '', department text NOT NULL DEFAULT '', department_path text NOT NULL DEFAULT '',
    manager text NOT NULL DEFAULT '', active boolean NOT NULL DEFAULT true, synced_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (business_id, odoo_id));
ALTER TABLE ai.odoo_employees ADD COLUMN IF NOT EXISTS department_odoo_id integer;
CREATE TABLE IF NOT EXISTS ai.odoo_departments (
    business_id uuid NOT NULL, odoo_id integer NOT NULL, name text NOT NULL, complete_name text NOT NULL DEFAULT '',
    parent_odoo_id integer, manager_odoo_id integer, manager_name text NOT NULL DEFAULT '',
    active boolean NOT NULL DEFAULT true, synced_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (business_id, odoo_id));
CREATE TABLE IF NOT EXISTS ai.employee_links (
    business_id uuid NOT NULL, user_id uuid NOT NULL, odoo_id integer NOT NULL, method text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (business_id, user_id));`

// withAIDepartments installs the AI tables for one test and removes what the
// test added: the whole schema when the test created it, otherwise its rows.
func withAIDepartments(t *testing.T, f syncFixture, businessIDs ...string) {
	t.Helper()
	var existed bool
	if err := f.store.pool.QueryRow(f.ctx,
		`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'ai')`).Scan(&existed); err != nil {
		t.Fatalf("look for ai schema: %v", err)
	}
	if _, err := f.store.pool.Exec(f.ctx, aiDepartmentsDDL); err != nil {
		t.Fatalf("create ai tables: %v", err)
	}
	t.Cleanup(func() {
		if !existed {
			_, _ = f.store.pool.Exec(f.ctx, `DROP SCHEMA ai CASCADE`)
			return
		}
		for _, table := range []string{"ai.odoo_departments", "ai.odoo_employees", "ai.employee_links"} {
			// table is a literal from this file, never request data.
			_, _ = f.store.pool.Exec(f.ctx, `DELETE FROM `+table+` WHERE business_id = ANY($1::uuid[])`, businessIDs)
		}
	})
}

func (f syncFixture) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := f.store.pool.Exec(f.ctx, sql, args...); err != nil {
		t.Fatalf("exec %q: %v", sql, err)
	}
}

func TestOdooDepartmentsWithoutAISchemaAreEmpty(t *testing.T) {
	f := newSyncFixture(t)
	var existed bool
	if err := f.store.pool.QueryRow(f.ctx,
		`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'ai')`).Scan(&existed); err != nil {
		t.Fatalf("look for ai schema: %v", err)
	}
	if existed {
		t.Skip("ai schema is installed on this database")
	}
	got, err := f.store.OdooDepartments(f.ctx, f.userID)
	if err != nil || len(got) != 0 {
		t.Fatalf("departments = %v, %v; want none, no error", got, err)
	}
	if _, err := f.store.OdooDepartmentDetail(f.ctx, f.userID, 1, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("detail err = %v, want ErrNotFound", err)
	}
}

func TestOdooDepartmentsAreOwnerScopedWithTrackedUsers(t *testing.T) {
	f := newTeamFixture(t)
	other := mustUser(t, f.ctx, f.store, "other-owner@example.com", "")
	otherBiz, err := f.store.CreateBusiness(f.ctx, other.ID, "Other", "team")
	if err != nil {
		t.Fatalf("create other business: %v", err)
	}
	withAIDepartments(t, f.syncFixture, f.bizID, otherBiz.ID)

	// Sales (7) under Board (1); Support (9) is archived; Ops (8) has no head.
	f.exec(t, `INSERT INTO ai.odoo_departments (business_id, odoo_id, name, complete_name, parent_odoo_id, manager_odoo_id, manager_name, active) VALUES
		($1, 1, 'Board', 'Board', NULL, 100, 'Mona Adel', true),
		($1, 7, 'Sales', 'Board / Sales', 1, 101, 'Karim Fathy', true),
		($1, 8, 'Ops', 'Board / Ops', 1, NULL, '', true),
		($1, 9, 'Support', 'Board / Support', 1, NULL, '', false),
		($2, 7, 'Foreign', 'Foreign', NULL, NULL, '', true)`, f.bizID, otherBiz.ID)
	f.exec(t, `INSERT INTO ai.odoo_employees (business_id, odoo_id, name, job, work_email, manager, department_odoo_id, active) VALUES
		($1, 100, 'Mona Adel', 'CEO', 'mona@example.com', '', 1, true),
		($1, 101, 'Karim Fathy', 'Sales Manager', 'karim@example.com', 'Mona Adel', 7, true),
		($1, 102, 'Sara Nabil', 'Sales Rep', 'sara@example.com', 'Karim Fathy', 7, true),
		($1, 103, 'Old Hand', 'Sales Rep', 'old@example.com', 'Karim Fathy', 7, false),
		($1, 104, 'Omar Said', 'Ops', 'omar@example.com', 'Mona Adel', 8, true),
		($2, 200, 'Foreign Person', '', '', '', 7, true)`, f.bizID, otherBiz.ID)
	// The owner is Karim (the head of Sales); the employee is Sara.
	f.exec(t, `INSERT INTO ai.employee_links (business_id, user_id, odoo_id, method) VALUES
		($1, $2, 101, 'manual'), ($1, $3, 102, 'work_email')`, f.bizID, f.userID, f.employeeID)

	got, err := f.store.OdooDepartments(f.ctx, f.userID)
	if err != nil {
		t.Fatalf("departments: %v", err)
	}
	if len(got) != 3 {
		t.Fatalf("departments = %+v, want Sales, Board, Ops (archived and foreign ones hidden)", got)
	}
	sales := got[0]
	if sales.ID != 7 || sales.Name != "Sales" || sales.Path != "Board / Sales" || sales.EmployeesTotal != 2 {
		t.Fatalf("first = %+v, want Sales with 2 active employees", sales)
	}
	if sales.ParentID == nil || *sales.ParentID != 1 {
		t.Fatalf("sales parent = %v, want 1", sales.ParentID)
	}
	if sales.Manager.Name != "Karim Fathy" || sales.Manager.UserID == nil || *sales.Manager.UserID != f.userID {
		t.Fatalf("sales manager = %+v, want Karim linked to the owner", sales.Manager)
	}
	if len(sales.TrackedUserIDs) != 2 {
		t.Fatalf("tracked = %v, want owner and employee", sales.TrackedUserIDs)
	}
	for _, d := range got[1:] {
		if d.Name == "Ops" && (d.Manager.UserID != nil || len(d.TrackedUserIDs) != 0 || d.EmployeesTotal != 1) {
			t.Fatalf("ops = %+v, want 1 untracked employee and no head", d)
		}
	}

	detail, err := f.store.OdooDepartmentDetail(f.ctx, f.userID, 1, "")
	if err != nil {
		t.Fatalf("board detail: %v", err)
	}
	if len(detail.Children) != 2 || detail.Children[0].Name != "Ops" || detail.Children[1].EmployeesTotal != 2 {
		t.Fatalf("children = %+v, want Ops and Sales (archived Support hidden)", detail.Children)
	}

	detail, err = f.store.OdooDepartmentDetail(f.ctx, f.userID, 7, "")
	if err != nil {
		t.Fatalf("sales detail: %v", err)
	}
	if len(detail.Employees) != 2 {
		t.Fatalf("employees = %+v, want the 2 active ones", detail.Employees)
	}
	karim, sara := detail.Employees[0], detail.Employees[1]
	if karim.Name != "Karim Fathy" || karim.UserID == nil || *karim.UserID != f.userID || karim.Manager != "Mona Adel" {
		t.Fatalf("karim = %+v", karim)
	}
	if sara.Email != "sara@example.com" || sara.UserID == nil || *sara.UserID != f.employeeID {
		t.Fatalf("sara = %+v", sara)
	}

	// Another owner's department with the same Odoo id is not reachable.
	if _, err := f.store.OdooDepartmentDetail(f.ctx, other.ID, 1, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("foreign detail err = %v, want ErrNotFound", err)
	}
	if d, err := f.store.OdooDepartmentDetail(f.ctx, other.ID, 7, ""); err != nil || d.Department.Name != "Foreign" {
		t.Fatalf("other owner's own Sales id = %+v, %v; want Foreign", d.Department, err)
	}
	if _, err := f.store.OdooDepartmentDetail(f.ctx, f.userID, 9, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("archived detail err = %v, want ErrNotFound", err)
	}
}
