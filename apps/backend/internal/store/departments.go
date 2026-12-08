package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Departments come from Odoo hr.department, cached by the AI service (apps/ai)
// in ai.odoo_departments; employees from ai.odoo_employees, and the BiBo user
// an employee is from ai.employee_links (ticket 159). The backend only reads
// that schema. A database without it (local dev, tests) yields no rows.

// OdooDepartmentManager is a department's head as Odoo names them, and the BiBo
// user they are when linked.
type OdooDepartmentManager struct {
	Name   string  `json:"name"`
	UserID *string `json:"user_id"`
	// Inferred: Odoo sets no head, so this is the direct manager most of the
	// department's employees report to.
	Inferred bool `json:"inferred"`
}

// OdooDepartment is one active Odoo department of a business the caller owns.
type OdooDepartment struct {
	ID             int                   `json:"id"`
	BusinessID     string                `json:"business_id"`
	Name           string                `json:"name"`
	Path           string                `json:"path"`
	ParentID       *int                  `json:"parent_id"`
	Manager        OdooDepartmentManager `json:"manager"`
	EmployeesTotal int                   `json:"employees_total"`
	TrackedUserIDs []string              `json:"tracked_user_ids"`
}

// OdooDepartmentChild is a direct sub-department.
type OdooDepartmentChild struct {
	ID             int    `json:"id"`
	Name           string `json:"name"`
	EmployeesTotal int    `json:"employees_total"`
}

// OdooDepartmentEmployee is one active Odoo employee of a department.
type OdooDepartmentEmployee struct {
	OdooID  int     `json:"odoo_id"`
	Name    string  `json:"name"`
	NameAr  string  `json:"name_ar"`
	Job     string  `json:"job"`
	Email   string  `json:"email"`
	Manager string  `json:"manager"`
	UserID  *string `json:"user_id"`
}

// OdooDepartmentDetail is a department with its employees and direct children.
type OdooDepartmentDetail struct {
	Department OdooDepartment           `json:"department"`
	Children   []OdooDepartmentChild    `json:"children"`
	Employees  []OdooDepartmentEmployee `json:"employees"`
}

// departmentLinks is the BiBo user behind each linked Odoo employee, limited to
// businesses $1 owns and to users still members there. Every query below
// starts with it, so ownership is enforced in one place.
const departmentLinks = `
WITH owned AS (SELECT id FROM businesses WHERE owner_user_id = $1),
links AS (
	SELECT l.business_id, l.odoo_id, l.user_id::text AS user_id
	  FROM ai.employee_links l
	  JOIN memberships m ON m.business_id = l.business_id AND m.user_id = l.user_id
	 WHERE l.business_id IN (SELECT id FROM owned)
)`

const departmentSelect = departmentLinks + `
SELECT d.odoo_id, d.business_id::text, d.name, d.complete_name, d.parent_odoo_id,
       coalesce(nullif(d.manager_name, ''),
                (SELECT me.name FROM ai.odoo_employees me
                  WHERE me.business_id = d.business_id AND me.odoo_id = h.head_id),
                h.common_manager, '') AS manager_name,
       (SELECT min(k.user_id) FROM links k
         WHERE k.business_id = d.business_id AND k.odoo_id = h.head_id) AS manager_user_id,
       (d.manager_odoo_id IS NULL AND coalesce(d.manager_name, '') = '') AS manager_inferred,
       (SELECT count(*) FROM ai.odoo_employees e
         WHERE e.business_id = d.business_id AND e.department_odoo_id = d.odoo_id AND e.active)::int AS employees_total,
       coalesce((SELECT array_agg(DISTINCT k.user_id ORDER BY k.user_id)
                   FROM ai.odoo_employees e
                   JOIN links k ON k.business_id = e.business_id AND k.odoo_id = e.odoo_id
                  WHERE e.business_id = d.business_id AND e.department_odoo_id = d.odoo_id AND e.active),
                '{}'::text[]) AS tracked_user_ids
  FROM ai.odoo_departments d
  -- Most departments in Odoo have no head set. Then the head is the person
  -- most of the department's employees report to (their direct manager).
  LEFT JOIN LATERAL (
	SELECT mode() WITHIN GROUP (ORDER BY e.manager) AS common_manager
	  FROM ai.odoo_employees e
	 WHERE e.business_id = d.business_id AND e.department_odoo_id = d.odoo_id
	   AND e.active AND e.manager <> ''
  ) cm ON true
  LEFT JOIN LATERAL (
	SELECT coalesce(d.manager_odoo_id,
	         (SELECT min(me.odoo_id) FROM ai.odoo_employees me
	           WHERE me.business_id = d.business_id AND me.name = cm.common_manager)) AS head_id,
	       cm.common_manager
  ) h ON true
 WHERE d.business_id IN (SELECT id FROM owned) AND d.active`

// isMissingAISchema reports an undefined table or schema: the AI layer is not
// installed on this database.
func isMissingAISchema(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && (pgErr.Code == "42P01" || pgErr.Code == "3F000")
}

func scanDepartment(row pgx.Row) (OdooDepartment, error) {
	var d OdooDepartment
	err := row.Scan(&d.ID, &d.BusinessID, &d.Name, &d.Path, &d.ParentID,
		&d.Manager.Name, &d.Manager.UserID, &d.Manager.Inferred, &d.EmployeesTotal, &d.TrackedUserIDs)
	if d.TrackedUserIDs == nil {
		d.TrackedUserIDs = []string{}
	}
	return d, err
}

// OdooDepartments lists the active Odoo departments of every business ownerID
// owns, largest first.
func (s *Store) OdooDepartments(ctx context.Context, ownerID string) ([]OdooDepartment, error) {
	rows, err := s.pool.Query(ctx, departmentSelect+`
 ORDER BY employees_total DESC, d.name, d.odoo_id`, ownerID)
	if err != nil {
		if isMissingAISchema(err) {
			return []OdooDepartment{}, nil
		}
		return nil, err
	}
	defer rows.Close()

	out := []OdooDepartment{}
	for rows.Next() {
		d, err := scanDepartment(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	if err := rows.Err(); err != nil {
		if isMissingAISchema(err) {
			return []OdooDepartment{}, nil
		}
		return nil, err
	}
	return out, nil
}

// OdooDepartmentDetail returns one active department of a business ownerID owns,
// with its active employees and direct sub-departments. businessID narrows the
// lookup when the owner has the same Odoo id in more than one business; empty
// means any. ErrNotFound when it is missing, inactive or not the caller's.
func (s *Store) OdooDepartmentDetail(ctx context.Context, ownerID string, odooID int, businessID string) (OdooDepartmentDetail, error) {
	var out OdooDepartmentDetail
	d, err := scanDepartment(s.pool.QueryRow(ctx, departmentSelect+`
   AND d.odoo_id = $2 AND ($3 = '' OR d.business_id::text = $3)
 ORDER BY d.business_id
 LIMIT 1`, ownerID, odooID, businessID))
	if errors.Is(err, pgx.ErrNoRows) || isMissingAISchema(err) {
		return out, ErrNotFound
	}
	if err != nil {
		return out, err
	}
	out.Department = d

	children, err := s.pool.Query(ctx,
		`SELECT c.odoo_id, c.name,
		        (SELECT count(*) FROM ai.odoo_employees e
		          WHERE e.business_id = c.business_id AND e.department_odoo_id = c.odoo_id AND e.active)::int
		   FROM ai.odoo_departments c
		  WHERE c.business_id = $1::uuid AND c.parent_odoo_id = $2 AND c.active
		  ORDER BY c.name, c.odoo_id`, d.BusinessID, d.ID)
	if err != nil {
		return out, err
	}
	out.Children = []OdooDepartmentChild{}
	for children.Next() {
		var c OdooDepartmentChild
		if err := children.Scan(&c.ID, &c.Name, &c.EmployeesTotal); err != nil {
			children.Close()
			return out, err
		}
		out.Children = append(out.Children, c)
	}
	children.Close()
	if err := children.Err(); err != nil {
		return out, err
	}

	employees, err := s.pool.Query(ctx, departmentLinks+`
SELECT e.odoo_id, e.name, e.name_ar, e.job, e.work_email, e.manager,
       (SELECT min(k.user_id) FROM links k WHERE k.business_id = e.business_id AND k.odoo_id = e.odoo_id)
  FROM ai.odoo_employees e
 WHERE e.business_id = $2::uuid AND e.department_odoo_id = $3 AND e.active
 ORDER BY e.name, e.odoo_id`, ownerID, d.BusinessID, d.ID)
	if err != nil {
		return out, err
	}
	defer employees.Close()
	out.Employees = []OdooDepartmentEmployee{}
	for employees.Next() {
		var e OdooDepartmentEmployee
		if err := employees.Scan(&e.OdooID, &e.Name, &e.NameAr, &e.Job, &e.Email, &e.Manager, &e.UserID); err != nil {
			return out, err
		}
		out.Employees = append(out.Employees, e)
	}
	return out, employees.Err()
}
