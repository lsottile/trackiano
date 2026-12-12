import { createDefaultPostgresRepository } from './postgres.js';

const STORAGE_METHODS = [
  'findBudgetId',
  'getBudgets',
  'getPeriodSpent',
  'getLatestSalaryDate',
  'getBudgetProgress',
  'getExpensesInRange',
  'getMonthlyExpenses',
  'getMonthlyExpenseDetails',
  'getRecentExpenses',
  'getSettings',
  'setDailyTarget',
  'claimSummaryPeriod',
  'getTotalSpentInPeriod',
  'getTotalSpentToday',
  'createExpenseAndGetTotalToday',
  'getCategoryExpenses',
  'createBudget',
  'getLastExpense',
  'deleteExpense',
  'markExpenseExtraordinary',
  'updateExpenseBudget',
  'createExpense',
  'findLearnedBudget',
  'recategorizeExpenseAndLearn',
  'findActiveMerchantMapping',
  'saveMerchantMapping',
  'getActiveMerchantMappings',
  'archiveMerchantMapping',
  'createPendingIngestionIfNew',
  'getPendingIngestion',
  'getPendingIngestionsByMerchant',
  'markPendingIngestionProcessed',
  'cancelPendingIngestion',
  'createExpenseIfNew',
  'createIngestedExpenseAndGetTotalToday',
  'createIncome',
  'deleteIncome',
];

export function createStorage({ postgresRepository } = {}) {
  const repository = postgresRepository ?? createDefaultPostgresRepository();

  return Object.fromEntries(STORAGE_METHODS.map((method) => [
    method,
    (...args) => repository[method](...args),
  ]));
}

let applicationStorage;
function callApplicationStorage(method, args) {
  applicationStorage ??= createStorage();
  return applicationStorage[method](...args);
}

export const findBudgetId = (...args) => callApplicationStorage('findBudgetId', args);
export const getBudgets = (...args) => callApplicationStorage('getBudgets', args);
export const getPeriodSpent = (...args) => callApplicationStorage('getPeriodSpent', args);
export const getLatestSalaryDate = (...args) => callApplicationStorage('getLatestSalaryDate', args);
export const getBudgetProgress = (...args) => callApplicationStorage('getBudgetProgress', args);
export const getExpensesInRange = (...args) => callApplicationStorage('getExpensesInRange', args);
export const getMonthlyExpenses = (...args) => callApplicationStorage('getMonthlyExpenses', args);
export const getMonthlyExpenseDetails = (...args) => callApplicationStorage('getMonthlyExpenseDetails', args);
export const getRecentExpenses = (...args) => callApplicationStorage('getRecentExpenses', args);
export const getSettings = (...args) => callApplicationStorage('getSettings', args);
export const setDailyTarget = (...args) => callApplicationStorage('setDailyTarget', args);
export const claimSummaryPeriod = (...args) => callApplicationStorage('claimSummaryPeriod', args);
export const getTotalSpentInPeriod = (...args) => callApplicationStorage('getTotalSpentInPeriod', args);
export const getTotalSpentToday = (...args) => callApplicationStorage('getTotalSpentToday', args);
export const createExpenseAndGetTotalToday = (...args) => callApplicationStorage('createExpenseAndGetTotalToday', args);
export const getCategoryExpenses = (...args) => callApplicationStorage('getCategoryExpenses', args);
export const createBudget = (...args) => callApplicationStorage('createBudget', args);
export const getLastExpense = (...args) => callApplicationStorage('getLastExpense', args);
export const deleteExpense = (...args) => callApplicationStorage('deleteExpense', args);
export const markExpenseExtraordinary = (...args) => callApplicationStorage('markExpenseExtraordinary', args);
export const updateExpenseBudget = (...args) => callApplicationStorage('updateExpenseBudget', args);
export const createExpense = (...args) => callApplicationStorage('createExpense', args);
export const findLearnedBudget = (...args) => callApplicationStorage('findLearnedBudget', args);
export const recategorizeExpenseAndLearn = (...args) => callApplicationStorage('recategorizeExpenseAndLearn', args);
export const findActiveMerchantMapping = (...args) => callApplicationStorage('findActiveMerchantMapping', args);
export const saveMerchantMapping = (...args) => callApplicationStorage('saveMerchantMapping', args);
export const getActiveMerchantMappings = (...args) => callApplicationStorage('getActiveMerchantMappings', args);
export const archiveMerchantMapping = (...args) => callApplicationStorage('archiveMerchantMapping', args);
export const createPendingIngestionIfNew = (...args) => callApplicationStorage('createPendingIngestionIfNew', args);
export const getPendingIngestion = (...args) => callApplicationStorage('getPendingIngestion', args);
export const getPendingIngestionsByMerchant = (...args) => callApplicationStorage('getPendingIngestionsByMerchant', args);
export const markPendingIngestionProcessed = (...args) => callApplicationStorage('markPendingIngestionProcessed', args);
export const cancelPendingIngestion = (...args) => callApplicationStorage('cancelPendingIngestion', args);
export const createExpenseIfNew = (...args) => callApplicationStorage('createExpenseIfNew', args);
export const createIngestedExpenseAndGetTotalToday = (...args) =>
  callApplicationStorage('createIngestedExpenseAndGetTotalToday', args);
export const createIncome = (...args) => callApplicationStorage('createIncome', args);
export const deleteIncome = (...args) => callApplicationStorage('deleteIncome', args);
