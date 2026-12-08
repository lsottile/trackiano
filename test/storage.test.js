import assert from 'node:assert/strict';
import test from 'node:test';

import { createStorage } from '../src/storage.js';

test('uses the injected PostgreSQL repository', async () => {
  const storage = createStorage({
    postgresRepository: { getBudgets: async () => ['postgres'] },
  });

  assert.deepEqual(await storage.getBudgets(), ['postgres']);
});

test('exposes the PostgreSQL feature methods', async () => {
  const calls = [];
  const storage = createStorage({
    postgresRepository: {
      findLearnedBudget: async (...args) => calls.push(['find', ...args]),
      recategorizeExpenseAndLearn: async (...args) => calls.push(['change', ...args]),
      markExpenseExtraordinary: async (...args) => calls.push(['extraordinary', ...args]),
      getRecentExpenses: async (...args) => calls.push(['recent', ...args]),
      createIngestedExpenseAndGetTotalToday: async (...args) => calls.push(['ingested', ...args]),
      createIncome: async (...args) => calls.push(['income', ...args]),
      deleteIncome: async (...args) => calls.push(['delete-income', ...args]),
    },
  });

  await storage.findLearnedBudget('a'.repeat(64));
  await storage.recategorizeExpenseAndLearn('expense', 'budget');
  await storage.markExpenseExtraordinary('expense');
  await storage.getRecentExpenses(20, { maxAmount: 100 });
  await storage.createIngestedExpenseAndGetTotalToday({ ingestId: 'takenos:1' });
  await storage.createIncome({ description: 'Sueldo', amount: 4150 });
  await storage.deleteIncome('income');
  assert.deepEqual(calls, [
    ['find', 'a'.repeat(64)],
    ['change', 'expense', 'budget'],
    ['extraordinary', 'expense'],
    ['recent', 20, { maxAmount: 100 }],
    ['ingested', { ingestId: 'takenos:1' }],
    ['income', { description: 'Sueldo', amount: 4150 }],
    ['delete-income', 'income'],
  ]);
});
