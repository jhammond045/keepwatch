import { expect, test } from 'bun:test';
import { rootsLine } from './code';

test('the roots line keeps the current roots and adds the suggested ones once', () => {
  expect(rootsLine(['/srv', '~/src'], ['/home/dev/.t3/projects', '/srv'])).toBe(
    'inventory: { locations: { roots: [/srv, ~/src, /home/dev/.t3/projects] } }',
  );
});
