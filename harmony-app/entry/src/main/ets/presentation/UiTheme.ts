// Shared materials for the native conversation workbench. System fonts keep
// Chinese text native and introduce no dependency on a remote font service.
export class UiTheme {
  static readonly surface: string = '#FFFFFF';
  static readonly canvas: string = '#F5F7FA';
  static readonly soft: string = '#F1F4F8';
  static readonly ink: string = '#202733';
  static readonly secondary: string = '#596677';
  static readonly muted: string = '#5F6C7D';
  static readonly line: string = '#E2E7EE';
  static readonly fieldLine: string = '#7A8799';
  static readonly disabled: string = '#E9EDF2';
  static readonly accent: string = '#3564C4';
  static readonly selected: string = '#EDF3FF';
  static readonly danger: string = '#A6404C';
  static readonly dangerSoft: string = '#FCF0F1';
  static readonly dangerLine: string = '#E4C9CE';
  static readonly warning: string = '#855A22';
  static readonly warningSoft: string = '#FCF5E8';
  static readonly warningLine: string = '#DECCA9';
  static readonly viewer: string = '#151B25';
  static readonly transparent: string = '#00000000';
  static readonly codeFont: string = 'monospace';
}
