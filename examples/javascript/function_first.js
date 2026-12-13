// A file whose first declaration is a function the program calls later. For
// such a file old js-debug's stopOnEntry breakpoint (line 1, column 1) landed
// inside work() at its first call (issue #858). js-debug v1.151 resolves entry
// to the first executable top-level statement instead. Drives both the
// function-breakpoint and stopOnEntry e2e cases; keep their line numbers stable.
function work(base) {
  const total = base + 1; // WORK_ENTRY_LINE
  return total;
}
console.log('started');
setTimeout(() => console.log('late total', work(41)), 1500);
