import type { Page } from '@playwright/test';

/** Start before the first navigation. No field contents or account names leave the browser. */
export async function countFirstRunActions(page: Page) {
  await page.addInitScript(() => {
    const actions: string[] = [];
    Object.assign(window, { firstRunActions: actions });
    document.addEventListener(
      'click',
      (event) => {
        const element = event.target as Element;
        if (element.closest('button, a, summary')) actions.push('click');
        else if (element.matches('input[type=checkbox],input[type=radio]')) actions.push('toggle');
      },
      true,
    );
    document.addEventListener(
      'change',
      (event) => {
        if (event.target instanceof HTMLSelectElement) actions.push('select');
      },
      true,
    );
    let lastField: Element | null = null;
    document.addEventListener(
      'focusout',
      () => {
        lastField = null;
      },
      true,
    );
    document.addEventListener(
      'input',
      (event) => {
        const element = event.target as Element;
        if (
          element.matches('textarea,input:not([type=checkbox]):not([type=radio])') &&
          element !== lastField
        ) {
          actions.push('fill');
          lastField = element;
        }
      },
      true,
    );
  });
  return () =>
    page.evaluate(() => (window as Window & { firstRunActions?: string[] }).firstRunActions ?? []);
}
