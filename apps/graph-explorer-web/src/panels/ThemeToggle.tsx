/** ThemeToggle: cycles light -> dark -> system through the shell's `useTheme` (1fdcd72f AC-UI42 control half). */
import type { ReactElement } from 'react';
import { nextThemeMode, useTheme } from '../app/theme';

export function ThemeToggle(): ReactElement {
  const { mode, cycle } = useTheme();
  return (
    <button type="button" className="gx-button" data-testid="theme-toggle" onClick={cycle}>
      Theme: {mode}
      <span className="gx-visually-hidden"> (activate to switch to {nextThemeMode(mode)})</span>
    </button>
  );
}
