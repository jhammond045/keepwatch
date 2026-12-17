/** Every runbook Keepwatch knows. Lead-owned: builders export arrays from their own files. */
import type { RunbookImpl } from '../types';
import { containersRunbooks } from './containers';
import { diskRunbooks } from './disk';
import { hostRunbooks } from './hosts';
import { powerRunbooks } from './power';

export const runbooks: RunbookImpl[] = [...powerRunbooks, ...diskRunbooks, ...containersRunbooks, ...hostRunbooks];
