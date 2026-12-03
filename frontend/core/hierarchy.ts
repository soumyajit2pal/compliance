/** Shared indexes for master trees and parent choices; API validation remains authoritative. */
export type OrganisationUnit = {
  id: string;
  name?: string;
  code?: string;
  unit_type?: string;
  parent_org_unit_id?: string | null;
};

export function organisationUnitLabel(unit: Pick<OrganisationUnit, 'name' | 'unit_type'> | undefined, parent?: Pick<OrganisationUnit, 'name'>) {
  if (unit?.name && unit.unit_type === 'SUB_DEPARTMENT' && parent?.name) {
    return parent.name + ' / ' + unit.name;
  }
  return unit?.name;
}

export function childIndex<T extends Record<string, any>>(rows: T[], parentField: keyof T) {
  const children = new Map<string | null, T[]>();
  for (const row of rows) {
    const parent = row[parentField] || null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(row);
  }
  return children;
}

export function subtreeIds(rows: Record<string, any>[], parentField: string, root: string) {
  const children = childIndex(rows, parentField), found = new Set<string>();
  const pending = root ? [root] : [];
  while (pending.length) {
    const id = pending.pop();
    if (found.has(id)) continue;
    found.add(id);
    pending.push(...(children.get(id) || []).map(row => row.id));
  }
  return found;
}
