// Keep saved cell indices stable even when some cameras are hidden or unassigned.
export function occupiedPages(cells, size, requested) {
  const pages = [];
  let total = 0;
  cells.forEach((cell, index) => {
    if (!cell) return;
    total++;
    const number = Math.floor(index / size);
    const previous = pages.at(-1);
    if (previous?.number === number) previous.last = total;
    else pages.push({number, first: total, last: total});
  });
  if (!pages.length) pages.push({number: 0, first: 0, last: 0});
  const active = pages.find(page => page.number >= requested) || pages.at(-1);
  return {pages, active, total};
}

export function trimVacantTail(cells, minimum) {
  while (cells.length > minimum && !cells.at(-1)) cells.pop();
  while (cells.length < minimum) cells.push(null);
  return cells;
}
