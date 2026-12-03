import { field } from './components.ts';
import { dashboardInfo } from './dashboard-info.ts';

export function guidanceInfo(label: string, context: string, example: string) {
  return dashboardInfo(label, [['How to use it', context], ['Example', example]]);
}

export function guidedField(label: string, control: string, context: string, example: string, help = '', css = '') {
  return field(label, control, help, css, guidanceInfo(label, context, example));
}
