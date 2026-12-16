// A module that the entry of the `app-server start` check imports. Why: the check sees that a load of
// the entry that fails does not make this module run again.
globalThis.siblingLoads = (globalThis.siblingLoads ?? 0) + 1;

export const siblingLoads = globalThis.siblingLoads;
