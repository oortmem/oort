import { forgetDatesConformance } from './forget-dates-conformance.js';
import { createMemoryStore } from './memory-store.js';

forgetDatesConformance('memory', async () => createMemoryStore());
