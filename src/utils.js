import { fail } from './errors.js';

export const find = (list, id) => {
  const item = list.find(i => i.id === id);
  if (!item) throw fail(404, 'Not found.');
  return item;
};
