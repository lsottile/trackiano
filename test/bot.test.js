import assert from 'node:assert/strict';
import test from 'node:test';
import { Composer } from 'grammy';

import {
  createMerchantSelectionPromptSender,
  createIngestedExpenseNotifier,
  createTimedMessageHandler,
  formatBudgetProgress,
  readBudgetProgressLines,
  resolvePeriodStart,
  decodeExtraordinaryExpenseCallback,
  decodeExpenseCallback,
  decodeIncomeCallback,
  decodeMerchantCallback,
  encodeExpenseCallback,
  encodeIncomeCallback,
  encodeMerchantCallback,
  handleBudget,
  handleDashboardCommand,
  handleExpenseMessage,
  handleWeeklyAverage,
  processPendingExpense,
  registerExpenseActionHandlers,
  registerIncomeActionHandlers,
  registerMerchantMappingHandlers,
  registerExtraordinaryExpenseConfirmationHandlers,
  startBot,
} from '../src/bot.js';

const noBudgetProgress = async () => '';

test('timed message handler logs Telegram queue lag and handler duration', async () => {
  const clock = [10_500, 12_000];
  const entries = [];
  const timed = createTimedMessageHandler(async () => 'replied', {
    now: () => clock.shift(),
    log: (entry) => entries.push(entry),
  });

  assert.equal(await timed({ message: { date: 7, text: '14 ice cream' } }), 'replied');
  assert.deepEqual(entries, [{ operation: 'text_message', queueLagMs: 3_500, handlerMs: 1_500 }]);
});

test('timed message handler still logs when the handler throws', async () => {
  const entries = [];
  const timed = createTimedMessageHandler(async () => { throw new Error('boom'); }, {
    now: () => 1_000,
    log: (entry) => entries.push(entry),
  });

  await assert.rejects(timed({ message: { date: 1 } }), /boom/);
  assert.equal(entries.length, 1);
});

test('bot startup preflight runs before construction and polling', async () => {
  const events = [];
  const started = await startBot({
    preflight: () => events.push('preflight'),
    startWebApp: null,
    createBot: () => {
      events.push('construct');
      return { start: () => { events.push('poll'); return 'started'; }, stop: () => {} };
    },
  });
  assert.equal(started, 'started');
  assert.deepEqual(events, ['preflight', 'construct', 'poll']);
});

test('bot startup failure prevents construction and polling', async () => {
  let constructed = false;
  await assert.rejects(startBot({
    preflight: () => { throw new Error('bad runtime'); },
    createBot: () => { constructed = true; },
  }), /bad runtime/);
  assert.equal(constructed, false);
});

test('/budget detail returns usage without reading budgets', async () => {
  const replies = [];
  let getBudgetsCalled = false;

  await handleBudget({
    match: 'detail',
    reply: (message) => {
      replies.push(message);
      return 'replied';
    },
  }, {
    getBudgets: async () => {
      getBudgetsCalled = true;
      return [];
    },
  });

  assert.equal(replies[0], 'Usage: /budget <category> [detail]');
  assert.equal(getBudgetsCalled, false);
});

test('/dashboard opens the configured web app', async () => {
  const replies = [];
  await handleDashboardCommand({
    reply: (...args) => replies.push(args),
  }, {
    webAppUrl: 'https://trackiano.example.com/app',
  });

  assert.equal(replies[0][0], 'Open the dashboard: https://trackiano.example.com/app');
});

test('/average excludes individual expenses above its optional cap', async () => {
  const replies = [];
  const calls = [];
  await handleWeeklyAverage({
    match: '100',
    reply: (message) => replies.push(message),
  }, {
    getExpensesInRange: async (...args) => {
      calls.push(args);
      return { food: 280, transport: 140 };
    },
    getTrailingWeeklyPeriod: () => ({
      start: '2026-08-18', end: '2026-08-25', days: 7,
    }),
  });

  assert.deepEqual(calls, [['2026-08-18', '2026-08-25', { maxAmount: 100 }]]);
  assert.match(replies[0], /Promedio últimos 7 días \(sin gastos extraordinarios\)/);
  assert.match(replies[0], /Promedio: \$60\.00\/día/);
  assert.match(replies[0], /Sin gastos mayores a \$100\.00/);
});

test('/average rejects an invalid cap without reading expenses', async () => {
  let readExpenses = false;
  const replies = [];
  await handleWeeklyAverage({
    match: '100 extra',
    reply: (message) => replies.push(message),
  }, {
    getExpensesInRange: async () => { readExpenses = true; },
  });

  assert.equal(replies[0], 'Usage: /average [maximum per expense]');
  assert.equal(readExpenses, false);
});

test('logs a Telegram expense rounded to cents with the abbreviated extraordinary action', async () => {
  const replies = [];
  const writes = [];
  await handleExpenseMessage({
    message: { text: '10.005 coffee | Food' },
    reply: async (...args) => replies.push(args),
  }, {
    findBudgetId: async () => '11111111-1111-1111-1111-111111111111',
    readBudgetProgressLines: noBudgetProgress,
    createExpenseAndGetTotalToday: async (expense) => {
      writes.push(expense);
      return {
        expenseId: '22222222-2222-2222-2222-222222222222',
        totalToday: 12.345,
      };
    },
  });

  assert.equal(writes[0].amount, 10.01);
  assert.equal(replies[0][0], 'Cargado ✓\nConsumo de hoy: $12.35');
  assert.deepEqual(
    replies[0][1].reply_markup.inline_keyboard.flat().map((button) => [
      button.text,
      decodeExpenseCallback(button.callback_data)?.action,
    ]),
    [
      ['Cambiar', 'recategorize'],
      ['Eliminar', 'delete'],
      ['*', 'mark-extraordinary'],
    ],
  );
  assert.ok(replies[0][1].reply_markup.inline_keyboard.flat().every(
    (button) => {
      const callback = decodeExpenseCallback(button.callback_data);
      return callback?.expenseId === '22222222-2222-2222-2222-222222222222';
    },
  ));
});

test('marks Investments regardless of capitalization extraordinary without confirmation', async () => {
  const writes = [];
  const replies = [];

  await handleExpenseMessage({
    message: { text: '200 index fund | investments' },
    reply: async (...args) => replies.push(args),
  }, {
    findBudgetId: async () => '11111111-1111-1111-1111-111111111111',
    readBudgetProgressLines: noBudgetProgress,
    createExpenseAndGetTotalToday: async (expense) => {
      writes.push(expense);
      return { expenseId: '22222222-2222-2222-2222-222222222222', totalToday: 0 };
    },
  });

  assert.deepEqual(writes, [{
    description: 'Index fund',
    amount: 200,
    budgetId: '11111111-1111-1111-1111-111111111111',
    isExtraordinary: true,
  }]);
  assert.match(replies[0][0], /Cargado/);
  assert.deepEqual(
    replies[0][1].reply_markup.inline_keyboard.flat().map((button) => button.text),
    ['Cambiar', 'Eliminar'],
  );
});

test('asks before persisting a non-Investments expense above the extraordinary suggestion threshold', async () => {
  const writes = [];
  const replies = [];
  const composer = new Composer();
  registerExtraordinaryExpenseConfirmationHandlers(composer, {
    readBudgetProgressLines: noBudgetProgress,
    createExpenseAndGetTotalToday: async (expense) => {
      writes.push(expense);
      return { expenseId: '22222222-2222-2222-2222-222222222222', totalToday: 0 };
    },
  });

  await handleExpenseMessage({
    message: { text: '151 hotel | Travel' },
    reply: async (...args) => replies.push(args),
  }, {
    findBudgetId: async () => '11111111-1111-1111-1111-111111111111',
  });

  assert.equal(writes.length, 0);
  assert.deepEqual(
    replies[0][1].reply_markup.inline_keyboard.flat().map((button) => button.text),
    ['Sí', 'No'],
  );
  const callback = replies[0][1].reply_markup.inline_keyboard[0][0].callback_data;
  assert.equal(decodeExtraordinaryExpenseCallback(callback)?.action, 'confirm');

  await composer.middleware()({
    update: { callback_query: { data: callback } },
    callbackQuery: { data: callback },
    answerCallbackQuery: async () => {},
    reply: async (...args) => replies.push(args),
  }, () => assert.fail('extraordinary confirmation must short-circuit'));

  assert.deepEqual(writes, [{
    description: 'Hotel',
    amount: 151,
    budgetId: '11111111-1111-1111-1111-111111111111',
    isExtraordinary: true,
  }]);
  assert.deepEqual(
    replies[1][1].reply_markup.inline_keyboard.flat().map((button) => button.text),
    ['Cambiar', 'Eliminar'],
  );
});

test('persists a confirmed ordinary expense without marking it extraordinary', async () => {
  const writes = [];
  const replies = [];
  const composer = new Composer();
  registerExtraordinaryExpenseConfirmationHandlers(composer, {
    readBudgetProgressLines: noBudgetProgress,
    createExpenseAndGetTotalToday: async (expense) => {
      writes.push(expense);
      return { expenseId: '22222222-2222-2222-2222-222222222222', totalToday: 151 };
    },
  });

  await handleExpenseMessage({
    message: { text: '151 hotel | Travel' },
    reply: async (...args) => replies.push(args),
  }, {
    findBudgetId: async () => '11111111-1111-1111-1111-111111111111',
  });
  const callback = replies[0][1].reply_markup.inline_keyboard[0][1].callback_data;

  await composer.middleware()({
    update: { callback_query: { data: callback } },
    callbackQuery: { data: callback },
    answerCallbackQuery: async () => {},
    reply: async () => {},
  }, () => assert.fail('ordinary confirmation must short-circuit'));

  assert.deepEqual(writes, [{
    description: 'Hotel',
    amount: 151,
    budgetId: '11111111-1111-1111-1111-111111111111',
    isExtraordinary: false,
  }]);
});

test('recategorizes the exact Telegram expense through inline category buttons', async () => {
  const expenseId = '11111111-1111-1111-1111-111111111111';
  const budgetId = '22222222-2222-2222-2222-222222222222';
  const replies = [];
  const updates = [];
  const composer = new Composer();
  registerExpenseActionHandlers(composer, {
    getBudgets: async () => [{ id: budgetId, name: 'Inversiones' }],
    recategorizeExpenseAndLearn: async (...args) => updates.push(args),
  });

  await composer.middleware()({
    update: { callback_query: { data: encodeExpenseCallback('recategorize', expenseId) } },
    callbackQuery: { data: encodeExpenseCallback('recategorize', expenseId) },
    answerCallbackQuery: async () => {},
    reply: async (...args) => replies.push(args),
  }, () => assert.fail('expense callback must short-circuit'));

  const categoryCallback = replies[0][1].reply_markup.inline_keyboard[0][0].callback_data;
  assert.deepEqual(decodeExpenseCallback(categoryCallback), {
    action: 'set-category', expenseId, budgetId,
  });

  await composer.middleware()({
    update: { callback_query: { data: categoryCallback } },
    callbackQuery: { data: categoryCallback },
    answerCallbackQuery: async () => {},
    reply: async (...args) => replies.push(args),
  }, () => assert.fail('category callback must short-circuit'));

  assert.deepEqual(updates, [[expenseId, budgetId]]);
  assert.equal(replies[1][0], 'Categoría actualizada a Inversiones ✓');
});

test('returns safe delimiter guidance for malformed delimited input', async () => {
  const replies = [];
  await handleExpenseMessage({
    message: { text: '5 snack | Category 2 |' },
    reply: async (message) => replies.push(message),
  });
  assert.deepEqual(replies, ['Use: {amount} {description} | {category}']);
});

test('explicit category skips learned lookup and provider inference', async () => {
  const calls = [];
  await handleExpenseMessage({ message: { text: '50 hotel | Travel and Lodging' }, reply: async () => {} }, {
    findBudgetId: async (name) => { calls.push(`explicit:${name}`); return 'travel-id'; },
    findLearnedBudget: async () => calls.push('learned'),
    inferCategory: async () => calls.push('provider'),
    readBudgetProgressLines: noBudgetProgress,
    createExpenseAndGetTotalToday: async (expense) => {
      calls.push(`write:${expense.budgetId}`);
      return { expenseId: '11111111-1111-1111-1111-111111111111', totalToday: 50 };
    },
  });
  assert.deepEqual(calls, ['explicit:Travel and Lodging', 'write:travel-id']);
});

test('learned hit skips provider and uses the shared success reply', async () => {
  const calls = [];
  const replies = [];
  await handleExpenseMessage({ message: { text: '  10\tCoffee Shop' }, reply: async (...args) => replies.push(args) }, {
    findLearnedBudget: async (fingerprint) => { calls.push(`learned:${fingerprint}`); return { id: 'food-id', name: 'Food' }; },
    getBudgets: async () => { calls.push('budgets'); return []; },
    inferCategory: async () => { calls.push('provider'); return []; },
    readBudgetProgressLines: noBudgetProgress,
    createExpenseAndGetTotalToday: async (expense) => {
      calls.push(`write:${expense.budgetId}`);
      return { expenseId: '11111111-1111-1111-1111-111111111111', totalToday: 10 };
    },
  });
  assert.equal(calls[0], 'learned:c798e5b18ed876efb8a937d27a0c48de53e3735e490e2116701901e369d8b7d9');
  assert.deepEqual(calls.slice(1), ['write:food-id']);
  assert.match(replies[0][0], /Categoría: Food/);
});

test('learned miss falls through to one ranked provider call and writes the top accepted ID', async () => {
  const calls = [];
  await handleExpenseMessage({ message: { text: '20 train' }, reply: async () => {} }, {
    findLearnedBudget: async () => { calls.push('learned'); return null; },
    getBudgets: async () => { calls.push('budgets'); return [{ id: 'transport-id', name: 'Transport' }]; },
    inferCategory: async () => { calls.push('provider'); return [{ budgetId: 'transport-id', categoryName: 'Transport', confidence: 0.7, reason: 'hidden' }]; },
    readBudgetProgressLines: noBudgetProgress,
    createExpenseAndGetTotalToday: async (expense) => {
      calls.push(`write:${expense.budgetId}`);
      return { expenseId: '11111111-1111-1111-1111-111111111111', totalToday: 20 };
    },
  });
  assert.deepEqual(calls, ['learned', 'budgets', 'provider', 'write:transport-id']);
});

test('default failure reporter emits only an exact structured coarse event', async () => {
  const output = [];
  const originalError = console.error;
  console.error = (message) => output.push(message);
  try {
    await handleExpenseMessage({
      message: { text: '10 sensitive description' },
      reply: async () => {},
    }, {
      findLearnedBudget: async () => { throw new Error('secret'); },
    });
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(output, ['{"operation":"learned_lookup","outcome":"failure"}']);
});

test('reports only coarse failure enums and ignores reporter failures', async () => {
  const cases = [
    {
      operation: 'learned_lookup',
      dependencies: { findLearnedBudget: async () => { throw new Error('secret'); } },
    },
    {
      operation: 'provider_lookup',
      dependencies: {
        findLearnedBudget: async () => null,
        getBudgets: async () => [{ id: 'private-id', name: 'Private category' }],
        inferCategory: async () => { throw new Error('secret'); },
      },
    },
    {
      operation: 'expense_write',
      dependencies: {
        findLearnedBudget: async () => ({ id: 'private-id', name: 'Private category' }),
        readBudgetProgressLines: noBudgetProgress,
        createExpenseAndGetTotalToday: async () => { throw new Error('secret'); },
      },
    },
  ];
  for (const { operation, dependencies } of cases) {
    const reports = [];
    const replies = [];
    await handleExpenseMessage({
      message: { text: '10 sensitive description' },
      reply: async (message) => replies.push(message),
    }, {
      ...dependencies,
      reportOperation: async (report) => {
        reports.push(report);
        throw new Error('reporter unavailable');
      },
    });
    assert.deepEqual(reports, [{ operation, outcome: 'failure' }]);
    assert.equal(Object.keys(reports[0]).length, 2);
    assert.equal(replies.length, 1);
    assert.doesNotMatch(JSON.stringify(reports), /sensitive|secret|private|10|error/i);
  }
});

test('reports correction failures without changing the generic reply', async () => {
  const reports = [];
  const replies = [];
  const composer = new Composer();
  registerExpenseActionHandlers(composer, {
    getBudgets: async () => [{ id: '22222222-2222-2222-2222-222222222222', name: 'Private' }],
    recategorizeExpenseAndLearn: async () => { throw new Error('secret'); },
    reportOperation: async (report) => {
      reports.push(report);
      throw new Error('reporter unavailable');
    },
  });
  const data = encodeExpenseCallback(
    'set-category',
    '11111111-1111-1111-1111-111111111111',
    '22222222-2222-2222-2222-222222222222',
  );
  await composer.middleware()({
    update: { callback_query: { data } }, callbackQuery: { data },
    answerCallbackQuery: async () => {}, reply: async (message) => replies.push(message),
  }, () => assert.fail('callback must short-circuit'));

  assert.deepEqual(reports, [{ operation: 'correction_write', outcome: 'failure' }]);
  assert.deepEqual(replies, ['No pude actualizar ese gasto. Probá de nuevo.']);
});

test('low confidence and provider failures reply safely without an expense write', async () => {
  for (const provider of [
    async () => [
      { budgetId: 'one', categoryName: 'Travel and Lodging', confidence: 0.6, reason: 'hidden' },
      { budgetId: 'two', categoryName: 'Travel', confidence: 0.5, reason: 'hidden' },
    ],
    async () => { throw new Error('timeout'); },
  ]) {
    const replies = [];
    let writes = 0;
    await handleExpenseMessage({ message: { text: '50 hotel' }, reply: async (message) => replies.push(message) }, {
      findLearnedBudget: async () => null,
      getBudgets: async () => [{ id: 'one', name: 'Travel and Lodging' }, { id: 'two', name: 'Travel' }],
      inferCategory: provider,
      readBudgetProgressLines: noBudgetProgress,
      createExpenseAndGetTotalToday: async () => { writes += 1; },
      reportOperation: () => {},
    });
    assert.equal(writes, 0);
    assert.match(replies[0], /Reenviá|Mandalo/);
    assert.doesNotMatch(replies[0], /hidden/);
  }
});

function expenseDependenciesThatMustNotRun(calls) {
  return {
    findBudgetId: async () => { calls.push('explicit'); return 'budget-id'; },
    findLearnedBudget: async () => { calls.push('learned'); return null; },
    getBudgets: async () => { calls.push('budgets'); return []; },
    inferCategory: async () => { calls.push('provider'); return []; },
    selectTopCandidate: () => { calls.push('select'); return null; },
    readBudgetProgressLines: noBudgetProgress,
    createExpenseAndGetTotalToday: async () => {
      calls.push('expense');
      return { expenseId: '11111111-1111-1111-1111-111111111111', totalToday: 0 };
    },
  };
}

test('records an income keyword message as income with its delete button and no expense path', async () => {
  const incomeId = '44444444-4444-4444-4444-444444444444';
  for (const [text, description] of [
    ['4150 sueldo', 'Sueldo'],
    ['4150 Salary December', 'Salary December'],
    ['4150 sueldo | Travel', 'Sueldo'],
  ]) {
    const calls = [];
    const incomes = [];
    const replies = [];
    await handleExpenseMessage({
      message: { text },
      reply: async (...args) => replies.push(args),
    }, {
      ...expenseDependenciesThatMustNotRun(calls),
      createIncome: async (income) => { incomes.push(income); return incomeId; },
    });

    assert.deepEqual(calls, [], text);
    assert.deepEqual(incomes, [{ description, amount: 4150 }], text);
    assert.deepEqual(replies, [[
      `✓ Income recorded: $4150.00 · ${description}`,
      {
        reply_markup: {
          inline_keyboard: [[{
            text: 'Eliminar',
            callback_data: encodeIncomeCallback('delete', incomeId),
          }]],
        },
      },
    ]], text);
  }
});

test('confirms an income without a delete button when no income id is returned', async () => {
  for (const missingId of ['', null, undefined]) {
    const replies = [];
    await handleExpenseMessage({
      message: { text: '4150 sueldo' },
      reply: async (...args) => replies.push(args),
    }, {
      createIncome: async () => missingId,
    });

    assert.deepEqual(replies, [['✓ Income recorded: $4150.00 · Sueldo']], String(missingId));
  }
});

test('keeps the expense path when an income keyword is not the first description word', async () => {
  const calls = [];
  const incomes = [];
  await handleExpenseMessage({ message: { text: '30 regalo sueldo' }, reply: async () => {} }, {
    findLearnedBudget: async () => { calls.push('learned'); return { id: 'gifts-id', name: 'Gifts' }; },
    readBudgetProgressLines: noBudgetProgress,
    createExpenseAndGetTotalToday: async (expense) => {
      calls.push(`expense:${expense.description}`);
      return { expenseId: '11111111-1111-1111-1111-111111111111', totalToday: 30 };
    },
    createIncome: async (income) => { incomes.push(income); return 'income-id'; },
  });

  assert.deepEqual(calls, ['learned', 'expense:Regalo sueldo']);
  assert.deepEqual(incomes, []);
});

test('rejects a non-positive income amount without writing anything', async () => {
  for (const text of ['0 sueldo', '-50 salary', '0.001 income']) {
    const calls = [];
    const incomes = [];
    const replies = [];
    await handleExpenseMessage({
      message: { text },
      reply: async (message) => replies.push(message),
    }, {
      ...expenseDependenciesThatMustNotRun(calls),
      createIncome: async (income) => { incomes.push(income); return 'income-id'; },
    });

    assert.deepEqual(calls, [], text);
    assert.deepEqual(incomes, [], text);
    assert.deepEqual(replies, ['Income amount must be greater than 0.'], text);
  }
});

test('reports an income write failure with a coarse event and a generic reply', async () => {
  const reports = [];
  const replies = [];
  await handleExpenseMessage({
    message: { text: '4150 sueldo' },
    reply: async (message) => replies.push(message),
  }, {
    createIncome: async () => { throw new Error('secret'); },
    reportOperation: (report) => reports.push(report),
  });

  assert.deepEqual(reports, [{ operation: 'income_write', outcome: 'failure' }]);
  assert.deepEqual(replies, ['Something went wrong, try again.']);
});

test('encodes income callback data below Telegrams 64-byte limit', () => {
  const incomeId = '44444444-4444-4444-4444-444444444444';
  const data = encodeIncomeCallback('delete', incomeId);
  assert.ok(Buffer.byteLength(data) <= 64);
  assert.deepEqual(decodeIncomeCallback(data), { action: 'delete', incomeId });
});

test('rejects malformed income callback data and keeps expense callbacks separate', () => {
  const id = '44444444-4444-4444-4444-444444444444';
  const valid = encodeIncomeCallback('delete', id);
  assert.equal(decodeIncomeCallback(valid.replace(/^in\./, 'ex.')), null);
  assert.equal(decodeIncomeCallback(encodeIncomeCallback('recategorize', id)), null);
  assert.equal(decodeIncomeCallback(`${valid}.extra`), null);
  assert.equal(decodeIncomeCallback('in.delete.not-an-id'), null);
  assert.equal(decodeIncomeCallback('in.delete'), null);
  assert.equal(decodeIncomeCallback(''), null);
  assert.equal(decodeIncomeCallback(encodeExpenseCallback('delete', id)), null);
  assert.equal(decodeExpenseCallback(valid), null);
});

test('soft-deletes the exact Telegram income through its inline button', async () => {
  const incomeId = '44444444-4444-4444-4444-444444444444';
  const deleted = [];
  const replies = [];
  let answered = false;
  const composer = new Composer();
  registerIncomeActionHandlers(composer, {
    deleteIncome: async (id) => deleted.push(id),
  });
  const callbackQuery = { data: encodeIncomeCallback('delete', incomeId) };

  await composer.middleware()({
    update: { callback_query: callbackQuery },
    callbackQuery,
    answerCallbackQuery: async () => { answered = true; },
    reply: async (message) => replies.push(message),
  }, () => assert.fail('income delete callback must short-circuit'));

  assert.equal(answered, true);
  assert.deepEqual(deleted, [incomeId]);
  assert.deepEqual(replies, ['Ingreso eliminado ✓']);
});

test('reports income delete failures with a coarse event and a Spanish retry reply', async () => {
  const reports = [];
  const replies = [];
  const composer = new Composer();
  registerIncomeActionHandlers(composer, {
    deleteIncome: async () => { throw new Error('secret'); },
    reportOperation: async (report) => {
      reports.push(report);
      throw new Error('reporter unavailable');
    },
  });
  const data = encodeIncomeCallback('delete', '44444444-4444-4444-4444-444444444444');
  await composer.middleware()({
    update: { callback_query: { data } }, callbackQuery: { data },
    answerCallbackQuery: async () => {}, reply: async (message) => replies.push(message),
  }, () => assert.fail('callback must short-circuit'));

  assert.deepEqual(reports, [{ operation: 'income_delete', outcome: 'failure' }]);
  assert.deepEqual(replies, ['No pude eliminar ese ingreso. Probá de nuevo.']);
});

test('passes non-income callbacks to the next handler without deleting', async () => {
  const composer = new Composer();
  registerIncomeActionHandlers(composer, {
    deleteIncome: async () => assert.fail('must not delete an income'),
  });
  const data = encodeExpenseCallback('delete', '11111111-1111-1111-1111-111111111111');
  let forwarded = false;

  await composer.middleware()({
    update: { callback_query: { data } }, callbackQuery: { data },
    answerCallbackQuery: async () => assert.fail('must not answer a foreign callback'),
    reply: async () => assert.fail('must not reply to a foreign callback'),
  }, () => { forwarded = true; });

  assert.equal(forwarded, true);
});

test('deletes the exact Telegram expense through its inline button', async () => {
  const expenseId = '11111111-1111-1111-1111-111111111111';
  const deleted = [];
  const replies = [];
  const composer = new Composer();
  registerExpenseActionHandlers(composer, {
    deleteExpense: async (id) => deleted.push(id),
  });
  const callbackQuery = { data: encodeExpenseCallback('delete', expenseId) };

  await composer.middleware()({
    update: { callback_query: callbackQuery },
    callbackQuery,
    answerCallbackQuery: async () => {},
    reply: async (message) => replies.push(message),
  }, () => assert.fail('delete callback must short-circuit'));

  assert.deepEqual(deleted, [expenseId]);
  assert.deepEqual(replies, ['Gasto eliminado ✓']);
});

test('marks the exact active Telegram expense extraordinary through its inline button', async () => {
  const expenseId = '11111111-1111-1111-1111-111111111111';
  const marked = [];
  const replies = [];
  const replyMarkupUpdates = [];
  const composer = new Composer();
  registerExpenseActionHandlers(composer, {
    markExpenseExtraordinary: async (id) => marked.push(id),
  });
  const callbackQuery = { data: encodeExpenseCallback('mark-extraordinary', expenseId) };

  await composer.middleware()({
    update: { callback_query: callbackQuery },
    callbackQuery,
    answerCallbackQuery: async () => {},
    editMessageReplyMarkup: async (options) => replyMarkupUpdates.push(options),
    reply: async (message) => replies.push(message),
  }, () => assert.fail('extraordinary callback must short-circuit'));

  assert.deepEqual(marked, [expenseId]);
  assert.deepEqual(replyMarkupUpdates, [{
    reply_markup: {
      inline_keyboard: [[
        {
          text: 'Cambiar',
          callback_data: encodeExpenseCallback('recategorize', expenseId),
        },
        {
          text: 'Eliminar',
          callback_data: encodeExpenseCallback('delete', expenseId),
        },
      ]],
    },
  }]);
  assert.deepEqual(replies, ['Gasto marcado como extraordinario ✓']);
});

test('encodes merchant callback data below Telegrams 64-byte limit', () => {
  const data = encodeMerchantCallback(
    'select',
    '11111111-1111-1111-1111-111111111111',
    '22222222-2222-2222-2222-222222222222',
  );
  assert.ok(Buffer.byteLength(data) <= 64);
  assert.deepEqual(decodeMerchantCallback(data), {
    action: 'select',
    sourceId: '11111111-1111-1111-1111-111111111111',
    budgetId: '22222222-2222-2222-2222-222222222222',
  });
});

test('rejects malformed merchant callback data', () => {
  assert.equal(decodeMerchantCallback('tm.select.not-a-uuid'), null);
  assert.equal(decodeMerchantCallback(encodeMerchantCallback(
    'review',
    '11111111-1111-1111-1111-111111111111',
    '22222222-2222-2222-2222-222222222222',
  )), null);
  assert.deepEqual(decodeMerchantCallback(encodeMerchantCallback(
    'cancel',
    '11111111-1111-1111-1111-111111111111',
  )), {
    action: 'cancel',
    sourceId: '11111111-1111-1111-1111-111111111111',
    budgetId: null,
  });
});

test('renders an unknown merchant prompt from all current live budgets', async () => {
  const sent = [];
  const prompt = createMerchantSelectionPromptSender({
    ownerId: 42,
    getBudgets: async () => [
      { id: '11111111-1111-1111-1111-111111111111', name: 'Coffee & Snacks' },
      { id: '22222222-2222-2222-2222-222222222222', name: 'Entertainment' },
      { id: '33333333-3333-3333-3333-333333333333', name: 'Restaurants' },
    ],
    sendMessage: async (...args) => { sent.push(args); },
  });

  await prompt({
    id: '44444444-4444-4444-4444-444444444444',
    merchant: 'ARTISTA DE CAFE',
    amount: 12.5,
    status: 'pending',
  });

  assert.equal(sent[0][1], 'Select a category for ARTISTA DE CAFE ($12.50):');
  assert.deepEqual(
    sent[0][2].reply_markup.inline_keyboard.flat().map((button) => button.text),
    ['Coffee & Snacks', 'Entertainment', 'Restaurants', 'Cancel'],
  );
  assert.equal(sent[0][2].reply_markup.inline_keyboard.length, 3);
  assert.equal(sent[0][2].reply_markup.inline_keyboard[0].length, 2);
  assert.equal(sent[0][2].reply_markup.inline_keyboard[2][0].text, 'Cancel');
});

test('sends an ingested expense confirmation with its action buttons', async () => {
  const sent = [];
  const notify = createIngestedExpenseNotifier({
    readBudgetProgressLines: noBudgetProgress,
    ownerId: 42,
    sendMessage: async (...args) => { sent.push(args); },
  });

  await notify({
    expenseId: '44444444-4444-4444-4444-444444444444',
    description: 'Uber Pay',
    amount: 12.5,
    budgetName: 'Transport',
    totalToday: 32.75,
  });

  assert.equal(sent[0][0], 42);
  assert.equal(
    sent[0][1],
    'Cargado ✓\nUber Pay: $12.50\nCategoría: Transport\nConsumo de hoy: $32.75',
  );
  assert.deepEqual(
    sent[0][2].reply_markup.inline_keyboard[0].map(({ text }) => text),
    ['Cambiar', 'Eliminar', '*'],
  );
});

test('processes only the selected pending expense and saves its mapping for future purchases', async () => {
  const events = [];
  const pending = {
    id: 'pending-1',
    ingestId: 'takenos:1',
    merchant: 'ARTISTA DE CAFE',
    description: 'Artista de Cafe',
    amount: 10,
  };
  const budget = { id: 'coffee', name: 'Coffee & Snacks' };
  const result = await processPendingExpense(pending, budget, {
    saveMerchantMapping: async (merchant, budgetId) => {
      events.push(`mapping:${merchant}:${budgetId}`);
    },
    createIngestedExpenseAndGetTotalToday: async (expense) => {
      events.push(`expense:${expense.ingestId}`);
      return { created: true, expenseId: 'expense-1', totalToday: 30 };
    },
    markPendingIngestionProcessed: async (id) => { events.push(`processed:${id}`); },
  });
  assert.deepEqual(events, [
    'mapping:ARTISTA DE CAFE:coffee',
    'expense:takenos:1',
    'processed:pending-1',
  ]);
  assert.deepEqual(result, { created: true, expenseId: 'expense-1', totalToday: 30 });
});

test('books a pending purchase on its original purchase date', async () => {
  const purchaseDate = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  const written = [];
  await processPendingExpense({
    id: 'pending-1',
    ingestId: 'takenos:1',
    merchant: 'ARTISTA DE CAFE',
    description: 'Artista',
    amount: 10,
    createdAt: purchaseDate,
  }, { id: 'coffee', name: 'Coffee & Snacks' }, {
    saveMerchantMapping: async () => {},
    createIngestedExpenseAndGetTotalToday: async (expense) => {
      written.push(expense);
      return { created: true, expenseId: 'expense-1', totalToday: 10 };
    },
    markPendingIngestionProcessed: async () => {},
  });
  assert.equal(written.length, 1);
  assert.equal(written[0].now, purchaseDate);
});

test('leaves a row pending if its expense write fails', async () => {
  let marked = false;
  await assert.rejects(processPendingExpense({
    id: 'pending-1',
    ingestId: 'takenos:1',
    merchant: 'ARTISTA DE CAFE',
    description: 'Artista',
    amount: 10,
  }, { id: 'coffee', name: 'Coffee & Snacks' }, {
    saveMerchantMapping: async () => {},
    createIngestedExpenseAndGetTotalToday: async () => { throw new Error('Storage unavailable'); },
    markPendingIngestionProcessed: async () => { marked = true; },
  }), /Storage unavailable/);
  assert.equal(marked, false);
});

test('marks a duplicate pending expense processed without creating it again', async () => {
  const marked = [];
  const result = await processPendingExpense({
    id: 'pending-1',
    ingestId: 'takenos:1',
    merchant: 'ARTISTA DE CAFE',
    description: 'Artista',
    amount: 10,
  }, { id: 'coffee', name: 'Coffee & Snacks' }, {
    saveMerchantMapping: async () => {},
    createIngestedExpenseAndGetTotalToday: async () => ({
      created: false,
      expenseId: null,
      totalToday: null,
    }),
    markPendingIngestionProcessed: async (id) => marked.push(id),
  });

  assert.deepEqual(result, { created: false, expenseId: null, totalToday: null });
  assert.deepEqual(marked, ['pending-1']);
});

test('selects a live budget and confirms one pending expense with its daily total', async () => {
  const replies = [];
  const events = [];
  const composer = new Composer();
  registerMerchantMappingHandlers(composer, {
    readBudgetProgressLines: noBudgetProgress,
    getPendingIngestion: async () => ({
      id: '11111111-1111-1111-1111-111111111111',
      ingestId: 'takenos:1',
      merchant: 'ARTISTA DE CAFE',
      description: 'Artista de Cafe',
      amount: 10,
      status: 'pending',
    }),
    getBudgets: async () => [
      { id: '22222222-2222-2222-2222-222222222222', name: 'Coffee & Snacks' },
      { id: '33333333-3333-3333-3333-333333333333', name: 'Entertainment' },
    ],
    saveMerchantMapping: async (merchant, budgetId) => {
      events.push(`mapping:${merchant}:${budgetId}`);
    },
    createIngestedExpenseAndGetTotalToday: async (expense) => {
      events.push(`expense:${expense.ingestId}`);
      return {
        created: true,
        expenseId: '44444444-4444-4444-4444-444444444444',
        totalToday: 42.5,
      };
    },
    markPendingIngestionProcessed: async (id) => { events.push(`processed:${id}`); },
  });
  const callbackQuery = {
    data: encodeMerchantCallback(
      'select',
      '11111111-1111-1111-1111-111111111111',
      '33333333-3333-3333-3333-333333333333',
    ),
  };
  await composer.middleware()({
    update: { callback_query: callbackQuery },
    callbackQuery,
    answerCallbackQuery: async () => {},
    reply: async (...args) => replies.push(args),
  }, () => assert.fail('select callback must short-circuit'));
  assert.deepEqual(events, [
    'mapping:ARTISTA DE CAFE:33333333-3333-3333-3333-333333333333',
    'expense:takenos:1',
    'processed:11111111-1111-1111-1111-111111111111',
  ]);
  assert.equal(
    replies[0][0],
    'Cargado ✓\nArtista de Cafe: $10.00\nCategoría: Entertainment\nConsumo de hoy: $42.50',
  );
  assert.deepEqual(
    replies[0][1].reply_markup.inline_keyboard[0].map(({ text }) => text),
    ['Cambiar', 'Eliminar', '*'],
  );
});

test('cancel callback deletes the pending ingestion without mapping or expense writes', async () => {
  const pendingId = '11111111-1111-1111-1111-111111111111';
  const replies = [];
  const events = [];
  const composer = new Composer();
  registerMerchantMappingHandlers(composer, {
    readBudgetProgressLines: noBudgetProgress,
    getPendingIngestion: async (id) => id === pendingId ? {
      id: pendingId, merchant: 'ARTISTA DE CAFE', status: 'pending',
    } : null,
    cancelPendingIngestion: async (id) => events.push(`cancel:${id}`),
    saveMerchantMapping: async () => events.push('mapping'),
    processPendingExpense: async () => events.push('process'),
  });
  const callbackQuery = { data: encodeMerchantCallback('cancel', pendingId) };

  await composer.middleware()({
    update: { callback_query: callbackQuery },
    callbackQuery,
    answerCallbackQuery: async () => {},
    reply: async (text) => replies.push(text),
  }, () => assert.fail('cancel callback must short-circuit'));

  assert.deepEqual(events, [`cancel:${pendingId}`]);
  assert.deepEqual(replies, ['Pending purchase discarded.']);
});

test('cancel callback rejects stale pending rows without deleting or processing', async () => {
  const replies = [];
  const composer = new Composer();
  registerMerchantMappingHandlers(composer, {
    readBudgetProgressLines: noBudgetProgress,
    getPendingIngestion: async () => ({
      id: '11111111-1111-1111-1111-111111111111',
      merchant: 'ARTISTA DE CAFE',
      status: 'processed',
    }),
    cancelPendingIngestion: async () => assert.fail('must not delete stale row'),
    processPendingExpense: async () => assert.fail('must not process stale row'),
  });
  const callbackQuery = {
    data: encodeMerchantCallback(
      'cancel',
      '11111111-1111-1111-1111-111111111111',
    ),
  };

  await composer.middleware()({
    update: { callback_query: callbackQuery },
    callbackQuery,
    answerCallbackQuery: async () => {},
    reply: async (text) => replies.push(text),
  }, () => {});

  assert.match(replies[0], /no longer available/i);
});

test('rejects a stale selected budget without changing mapping or pending rows', async () => {
  const replies = [];
  const composer = new Composer();
  registerMerchantMappingHandlers(composer, {
    readBudgetProgressLines: noBudgetProgress,
    getPendingIngestion: async () => ({
      id: '11111111-1111-1111-1111-111111111111',
      merchant: 'ARTISTA DE CAFE',
      status: 'pending',
    }),
    getBudgets: async () => [{
      id: '22222222-2222-2222-2222-222222222222', name: 'Coffee & Snacks',
    }],
    processPendingExpense: async () => assert.fail('must not process stale budget'),
  });
  const callbackQuery = {
    data: encodeMerchantCallback(
      'select',
      '11111111-1111-1111-1111-111111111111',
      '33333333-3333-3333-3333-333333333333',
    ),
  };
  await composer.middleware()({
    update: { callback_query: callbackQuery },
    callbackQuery,
    answerCallbackQuery: async () => {},
    reply: async (text) => replies.push(text),
  }, () => {});
  assert.match(replies[0], /no longer available/i);
});

test('rejects an already-processed pending row without writing again', async () => {
  const replies = [];
  const composer = new Composer();
  registerMerchantMappingHandlers(composer, {
    readBudgetProgressLines: noBudgetProgress,
    getPendingIngestion: async () => ({
      id: '11111111-1111-1111-1111-111111111111',
      merchant: 'ARTISTA DE CAFE',
      status: 'processed',
    }),
    getBudgets: async () => [{
      id: '22222222-2222-2222-2222-222222222222', name: 'Coffee & Snacks',
    }],
    processPendingExpense: async () => assert.fail('must not reprocess a handled row'),
  });
  const callbackQuery = {
    data: encodeMerchantCallback(
      'select',
      '11111111-1111-1111-1111-111111111111',
      '22222222-2222-2222-2222-222222222222',
    ),
  };
  await composer.middleware()({
    update: { callback_query: callbackQuery },
    callbackQuery,
    answerCallbackQuery: async () => {},
    reply: async (text) => replies.push(text),
  }, () => {});
  assert.match(replies[0], /no longer available/i);
});

test('reports pending merchant processing failures', async () => {
  const replies = [];
  const reports = [];
  const composer = new Composer();
  registerMerchantMappingHandlers(composer, {
    readBudgetProgressLines: noBudgetProgress,
    getPendingIngestion: async () => ({
      id: '11111111-1111-1111-1111-111111111111',
      merchant: 'ARTISTA DE CAFE',
      status: 'pending',
    }),
    getBudgets: async () => [{
      id: '22222222-2222-2222-2222-222222222222', name: 'Coffee & Snacks',
    }],
    processPendingExpense: async () => { throw new Error('Storage unavailable'); },
    reportOperation: async (report) => { reports.push(report); },
  });
  const callbackQuery = {
    data: encodeMerchantCallback(
      'select',
      '11111111-1111-1111-1111-111111111111',
      '22222222-2222-2222-2222-222222222222',
    ),
  };
  await composer.middleware()({
    update: { callback_query: callbackQuery },
    callbackQuery,
    answerCallbackQuery: async () => {},
    reply: async (text) => replies.push(text),
  }, () => {});
  assert.match(replies[0], /failed/i);
  assert.deepEqual(reports, [{ operation: 'pending_merchant_processing', outcome: 'failure' }]);
});

test('a non-owner mapping callback replies Unauthorized before any storage access', async () => {
  const replies = [];
  const composer = new Composer();
  composer.use((ctx, next) => {
    if (ctx.from?.id !== 42) return ctx.reply('Unauthorized');
    return next();
  });
  registerMerchantMappingHandlers(composer, {
    readBudgetProgressLines: noBudgetProgress,
    getPendingIngestion: async () => assert.fail('must not read storage'),
  });
  await composer.middleware()({
    callbackQuery: {
      data: encodeMerchantCallback(
        'select',
        '11111111-1111-1111-1111-111111111111',
        '22222222-2222-2222-2222-222222222222',
      ),
    },
    from: { id: 7 },
    reply: async (text) => replies.push(text),
  }, () => assert.fail('authorization must short-circuit callback handlers'));
  assert.deepEqual(replies, ['Unauthorized']);
});

test('a non-owner cancel callback replies Unauthorized before any storage access', async () => {
  const replies = [];
  const composer = new Composer();
  composer.use((ctx, next) => {
    if (ctx.from?.id !== 42) return ctx.reply('Unauthorized');
    return next();
  });
  registerMerchantMappingHandlers(composer, {
    readBudgetProgressLines: noBudgetProgress,
    getPendingIngestion: async () => assert.fail('must not read storage'),
    cancelPendingIngestion: async () => assert.fail('must not delete storage'),
  });
  await composer.middleware()({
    callbackQuery: {
      data: encodeMerchantCallback(
        'cancel',
        '11111111-1111-1111-1111-111111111111',
      ),
    },
    from: { id: 7 },
    reply: async (text) => replies.push(text),
  }, () => assert.fail('authorization must short-circuit callback handlers'));
  assert.deepEqual(replies, ['Unauthorized']);
});

test('budget progress shows the share left in the category and the total spent', () => {
  assert.equal(
    formatBudgetProgress({
      budgetName: 'Restaurants', budgetAmount: 150, budgetSpent: 14.66, totalBudget: 2100, totalSpent: 75.42,
    }),
    'Restaurants: $14.66 de $150.00 · te queda 90%\nTotal: $75.42 de $2100.00 (4%)',
  );
});

test('budget progress shows the overspend instead of a negative share', () => {
  assert.equal(
    formatBudgetProgress({
      budgetName: 'Restaurants', budgetAmount: 150, budgetSpent: 162, totalBudget: 2100, totalSpent: 1240,
    }),
    'Restaurants: $162.00 de $150.00 · te pasaste $12.00\nTotal: $1240.00 de $2100.00 (59%)',
  );
  assert.match(
    formatBudgetProgress({ budgetName: 'Work', budgetAmount: 0, budgetSpent: 5, totalBudget: 0, totalSpent: 5 }),
    /^Work: \$5\.00 de \$0\.00 · te pasaste \$5\.00\nTotal: \$5\.00 de \$0\.00$/,
  );
});

test('the period starts on the latest salary and falls back to the configured payday', async () => {
  assert.equal(await resolvePeriodStart({ getLatestSalaryDate: async () => '2026-12-11' }), '2026-12-11');

  const previousPayDay = process.env.PAY_DATE_DAY;
  process.env.PAY_DATE_DAY = '7';
  try {
    const fallback = await resolvePeriodStart({
      getLatestSalaryDate: async () => null,
      now: new Date(2026, 11, 11),
    });
    assert.deepEqual(fallback, new Date(2026, 11, 7));
  } finally {
    if (previousPayDay === undefined) delete process.env.PAY_DATE_DAY;
    else process.env.PAY_DATE_DAY = previousPayDay;
  }
});

test('budget progress lines read the category from the salary period start', async () => {
  const reads = [];
  const lines = await readBudgetProgressLines('budget-1', {
    getLatestSalaryDate: async () => '2026-12-11',
    getBudgetProgress: async (...args) => {
      reads.push(args);
      return { budgetName: 'Coffee', budgetAmount: 150, budgetSpent: 15, totalBudget: 2100, totalSpent: 210 };
    },
  });

  assert.deepEqual(reads, [['budget-1', '2026-12-11']]);
  assert.equal(lines, '\nCoffee: $15.00 de $150.00 · te queda 90%\nTotal: $210.00 de $2100.00 (10%)');
});

test('budget progress lines are empty for Investments', async () => {
  const lines = await readBudgetProgressLines('budget-1', {
    getLatestSalaryDate: async () => '2026-12-11',
    getBudgetProgress: async () => ({
      budgetName: 'Investments', budgetAmount: 2050, budgetSpent: 0, totalBudget: 2100, totalSpent: 0,
    }),
  });

  assert.equal(lines, '');
});

test('a failed progress read is reported and leaves the saved expense confirmation intact', async () => {
  const reports = [];
  const replies = [];
  await handleExpenseMessage({
    message: { text: '14 ice cream | Restaurants' },
    reply: async (...args) => replies.push(args),
  }, {
    findBudgetId: async () => 'budget-1',
    createExpenseAndGetTotalToday: async () => ({ expenseId: 'expense-1', totalToday: 74.76 }),
    readBudgetProgressLines: (budgetId, options) => readBudgetProgressLines(budgetId, {
      ...options,
      getLatestSalaryDate: async () => '2026-12-11',
      getBudgetProgress: async () => { throw new Error('database down'); },
    }),
    reportOperation: (report) => reports.push(report),
  });

  assert.equal(replies[0][0], 'Cargado ✓\nConsumo de hoy: $74.76');
  assert.deepEqual(reports, [{ operation: 'budget_progress', outcome: 'failure' }]);
});

test('an expense confirmation shows budget progress between the category and the daily total', async () => {
  const replies = [];
  await handleExpenseMessage({
    message: { text: '14 ice cream' },
    reply: async (...args) => replies.push(args),
  }, {
    findLearnedBudget: async () => ({ id: 'budget-1', name: 'Restaurants' }),
    createExpenseAndGetTotalToday: async () => ({ expenseId: 'expense-1', totalToday: 75.42 }),
    readBudgetProgressLines: async (budgetId) => {
      assert.equal(budgetId, 'budget-1');
      return '\nRestaurants: $14.66 de $150.00 · te queda 90%\nTotal: $75.42 de $2100.00 (4%)';
    },
  });

  assert.equal(
    replies[0][0],
    'Cargado ✓\nCategoría: Restaurants\nRestaurants: $14.66 de $150.00 · te queda 90%\n' +
      'Total: $75.42 de $2100.00 (4%)\nConsumo de hoy: $75.42',
  );
});

test('only a declined extraordinary confirmation shows budget progress', async () => {
  const replies = [];
  const composer = new Composer();
  registerExtraordinaryExpenseConfirmationHandlers(composer, {
    readBudgetProgressLines: async () => '\nTravel: $151.00 de $300.00 · te queda 50%\nTotal: $151.00 de $2100.00 (7%)',
    createExpenseAndGetTotalToday: async () => ({ expenseId: 'expense-1', totalToday: 151 }),
  });

  for (const answer of ['Sí', 'No']) {
    const prompts = [];
    await handleExpenseMessage({
      message: { text: '151 hotel | Travel' },
      reply: async (...args) => prompts.push(args),
    }, { findBudgetId: async () => 'budget-1' });
    const button = prompts[0][1].reply_markup.inline_keyboard.flat().find(({ text }) => text === answer);
    await composer.middleware()({
      update: { callback_query: { data: button.callback_data } },
      callbackQuery: { data: button.callback_data },
      answerCallbackQuery: async () => {},
      reply: async (...args) => replies.push(args),
    }, () => assert.fail('extraordinary confirmation must short-circuit'));
  }

  assert.equal(replies[0][0], 'Cargado ✓\nConsumo de hoy: $151.00');
  assert.equal(
    replies[1][0],
    'Cargado ✓\nTravel: $151.00 de $300.00 · te queda 50%\nTotal: $151.00 de $2100.00 (7%)\nConsumo de hoy: $151.00',
  );
});

test('an ingested expense confirmation reads progress for its budget', async () => {
  const sent = [];
  const notify = createIngestedExpenseNotifier({
    ownerId: 42,
    sendMessage: async (...args) => { sent.push(args); },
    readBudgetProgressLines: async (budgetId) => {
      assert.equal(budgetId, 'transport');
      return '\nTransport: $12.50 de $220.00 · te queda 94%\nTotal: $32.75 de $2100.00 (2%)';
    },
  });

  await notify({
    expenseId: 'expense-1',
    description: 'Uber Pay',
    amount: 12.5,
    budgetId: 'transport',
    budgetName: 'Transport',
    totalToday: 32.75,
  });

  assert.equal(
    sent[0][1],
    'Cargado ✓\nUber Pay: $12.50\nCategoría: Transport\nTransport: $12.50 de $220.00 · te queda 94%\n' +
      'Total: $32.75 de $2100.00 (2%)\nConsumo de hoy: $32.75',
  );
});
