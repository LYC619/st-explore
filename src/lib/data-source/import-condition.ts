export interface ImportCondition {
  action: 'add' | 'overwrite';
  expectedUpdatedAt?: number;
}

export function importOutcome(condition: ImportCondition, incoming: number, current: number | undefined) {
  if (current === undefined) return condition.action === 'add' ? 'written' : 'deleted';
  if (condition.action === 'add' || current >= incoming) return 'conflict';
  return condition.expectedUpdatedAt === undefined || current === condition.expectedUpdatedAt ? 'written' : 'conflict';
}
