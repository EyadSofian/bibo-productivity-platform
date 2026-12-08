from bibo_ai.odoo import department_from_odoo, employee_from_odoo


def test_department_with_parent_and_manager():
    row = {
        "id": 7,
        "name": "Sales",
        "complete_name": "BOARD / CEO / Sales",
        "parent_id": [3, "BOARD / CEO"],
        "manager_id": [41, "Mona Adel"],
        "active": True,
    }
    assert department_from_odoo(row) == {
        "odoo_id": 7,
        "name": "Sales",
        "complete_name": "BOARD / CEO / Sales",
        "parent_odoo_id": 3,
        "manager_odoo_id": 41,
        "manager_name": "Mona Adel",
        "active": True,
    }


def test_department_relations_may_be_false():
    row = {"id": 1, "name": " BOARD ", "complete_name": False, "parent_id": False, "manager_id": False, "active": False}
    d = department_from_odoo(row)
    assert d["name"] == "BOARD"
    assert d["complete_name"] == "BOARD"  # falls back to the name
    assert d["parent_odoo_id"] is None
    assert d["manager_odoo_id"] is None
    assert d["manager_name"] == ""
    assert d["active"] is False


def test_department_missing_fields_are_defaults():
    d = department_from_odoo({"id": 9, "name": "Ops"})
    assert d["parent_odoo_id"] is None and d["manager_name"] == "" and d["active"] is True


def test_employee_keeps_the_department_id():
    row = {
        "id": 12,
        "name": "Ahmed Ali ",
        "work_email": "Ahmed@Example.com",
        "private_email": False,
        "department_id": [7, "BOARD / CEO / Sales"],
        "job_id": [2, "Sales Rep"],
        "job_title": False,
        "parent_id": [41, "Mona Adel"],
        "active": True,
    }
    e = employee_from_odoo(row)
    assert e == {
        "odoo_id": 12,
        "name": "Ahmed Ali",
        "work_email": "ahmed@example.com",
        "private_email": "",
        "job": "Sales Rep",
        "department_path": "BOARD / CEO / Sales",
        "department": "Sales",
        "department_odoo_id": 7,
        "manager": "Mona Adel",
    }


def test_employee_without_department():
    e = employee_from_odoo({"id": 3, "name": "X", "department_id": False, "parent_id": False, "job_title": "CEO"})
    assert e["department_odoo_id"] is None
    assert e["department"] == "" and e["department_path"] == ""
    assert e["manager"] == "" and e["job"] == "CEO"
