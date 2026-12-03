"""Department ownership derived from current applicability and owner assignments."""
from collections import Counter

COVERED = {'APPLICABLE', 'PARTIALLY_APPLICABLE'}


def covered_departments(assessments):
    return list(dict.fromkeys(row['org_unit_id'] for row in assessments
                              if row['org_unit_id'] and row['applicability_status'] in COVERED))


def business_departments(obligation, assessments):
    return covered_departments(assessments) or ([obligation['business_owner_unit_id']] if obligation.get('business_owner_unit_id') else [])


def missing_department_owners(assessments, owners):
    counts = Counter(row['org_unit_id'] for row in owners if row['owner_role'] == 'BUSINESS' and row['user_id'])
    return [unit for unit in covered_departments(assessments) if counts[unit] != 1]
