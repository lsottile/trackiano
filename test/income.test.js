import assert from 'node:assert/strict';
import test from 'node:test';

import { isIncomeDescription } from '../src/income.js';

test('detects every income keyword as the first description word', () => {
  for (const description of ['Sueldo', 'Salary December', 'Ingreso extra', 'Income']) {
    assert.equal(isIncomeDescription(description), true, description);
  }
});

test('detects income keywords regardless of case and accents', () => {
  for (const description of ['SUELDO', 'sAlArY bonus', 'Íngreso', 'íncome', 'SuéLdo']) {
    assert.equal(isIncomeDescription(description), true, description);
  }
});

test('ignores income keywords that are not the first description word', () => {
  assert.equal(isIncomeDescription('Regalo sueldo'), false);
  assert.equal(isIncomeDescription('Monthly salary'), false);
});

test('ignores non-keyword descriptions and words that only start with a keyword', () => {
  for (const description of ['Coffee', 'Salaryman lunch', 'Incomes', 'Sueldos', '']) {
    assert.equal(isIncomeDescription(description), false, description);
  }
});
