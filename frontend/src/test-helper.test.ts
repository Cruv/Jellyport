// What is there only for tests stays out of the app (task 4.1a).
import { expect, it } from 'vitest';

const files = import.meta.glob<string>('./**/*.{ts,tsx}', {
  query: '?raw',
  import: 'default',
  eager: true,
});

it('is imported by no file of the app', () => {
  const app = Object.entries(files).filter(([file]) => !/\.test(-helper)?\.tsx?$/.test(file));
  expect(app.map(([file]) => file)).toContain('./client.ts');
  expect(files).toHaveProperty(['./pretend-server.test-helper.ts']);
  // Every other name for something of a test counts too, so that it cannot come back under one.
  const found = app.filter(
    ([file, text]) => /pretend/i.test(file) || /\.test(-helper)?\b/.test(text),
  );
  expect(found.map(([file]) => file)).toEqual([]);
});
