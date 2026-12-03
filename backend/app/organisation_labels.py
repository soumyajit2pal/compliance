"""Display department paths while preserving stored organisation names and IDs."""
import sqlalchemy as sa
from . import models as m
from .table_filters import ColumnLabel


def unit_label(unit_id, units):
    unit = units.get(unit_id)
    if not unit:
        return None
    parent = units.get(unit.get('parent_org_unit_id'))
    if unit.get('unit_type') == 'SUB_DEPARTMENT' and parent:
        return f"{parent['name']} / {unit['name']}"
    return unit['name']


def unit_column_label(unit_id, units):
    label = unit_label(unit_id, units)
    name = units.get(unit_id, {}).get('name')
    return ColumnLabel(label, name) if label and name != label else label


def units_with_labels(*columns):
    unit = m.organisational_unit
    parent = unit.alias('parent_department')
    display_name = sa.case(
        (sa.and_(unit.c.unit_type == 'SUB_DEPARTMENT', parent.c.id.is_not(None)),
         parent.c.name + sa.literal(' / ') + unit.c.name),
        else_=unit.c.name,
    ).label('display_name')
    return sa.select(*columns, display_name).select_from(
        unit.outerjoin(parent, unit.c.parent_org_unit_id == parent.c.id)
    )
