type AssessmentScope = {org_unit_id: string | null; applicability_status: string | null};
type Owner = {org_unit_id: string; owner_role: string; user_id?: string | null};

export function coveredDepartmentIds(assessments: AssessmentScope[]): string[] {
  return [...new Set(assessments.filter(scope =>
    scope.org_unit_id && ['APPLICABLE','PARTIALLY_APPLICABLE'].includes(scope.applicability_status)
  ).map(scope=>scope.org_unit_id))];
}

export function departmentsNeedingBusinessOwner(covered: string[], owners: Owner[]): string[] {
  const counts=new Map<string, number>();
  for(const owner of owners){
    if(owner.owner_role==='BUSINESS'&&owner.user_id)counts.set(owner.org_unit_id,(counts.get(owner.org_unit_id)||0)+1);
  }
  return covered.filter(unit=>counts.get(unit)!==1);
}
