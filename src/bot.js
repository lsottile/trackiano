import "dotenv/config";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { Api, Bot, Composer } from "grammy";
import { inferCategory, selectTopCandidate } from "./inferCategory.js";
import { parseMessage } from "./parseMessage.js";
import { isIncomeDescription } from "./income.js";
import { fingerprintDescription } from "./descriptionFingerprint.js";
import {
  buildLowConfidenceReply,
  GENERIC_SAFE_CATEGORY_RESPONSE,
} from "./categoryResponses.js";
import {
  findBudgetId,
  createExpenseAndGetTotalToday,
  getBudgets,
  getMonthlyExpenses,
  getCategoryExpenses,
  getPeriodSpent,
  getLatestSalaryDate,
  getBudgetProgress,
  createBudget,
  deleteExpense,
  deleteIncome,
  markExpenseExtraordinary,
  findLearnedBudget,
  recategorizeExpenseAndLearn,
  createIngestedExpenseAndGetTotalToday,
  getPendingIngestion,
  markPendingIngestionProcessed,
  cancelPendingIngestion,
  saveMerchantMapping,
  createIncome,
} from "./storage.js";
import { formatMoney, roundMoney } from "./money.js";
import { getPeriodStart, daysUntilPayday } from "./pay.js";
import { getTrailingWeeklyPeriod } from "./periods.js";
import { formatMonthlySummary, formatWeeklyAverage } from "./summary.js";
import { createMiniAppServer } from "./miniapp.js";
import { handleTargetCommand } from "./target.js";
import { assertRuntimeAndBackend, assertRuntimeEnvironment } from "./runtimeConfig.js";

const isDirectExecution = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href,
);
if (isDirectExecution) { assertRuntimeAndBackend(); assertRuntimeEnvironment(); }

const OWNER_ID = Number(process.env.TELEGRAM_OWNER_ID);
const bot = new Composer();
const pendingExtraordinaryExpenseConfirmations = new Map();

function resolveWebAppPort() {
  const candidates = [
    process.env.PORT,
    process.env.RAILWAY_TCP_APPLICATION_PORT,
    process.env.RAILWAY_TCP_PROXY_PORT,
    process.env.RAILWAY_PORT,
  ];
  const value = candidates.find((candidate) => candidate && candidate.trim());
  return Number(value ?? 3000);
}

function defaultOperationReporter({ operation }) {
  console.error(JSON.stringify({ operation, outcome: "failure" }));
}

// The period starts on the latest recorded salary; PAY_DATE_DAY is only the fallback.
export async function resolvePeriodStart({
  getLatestSalaryDate: readSalaryDate = getLatestSalaryDate,
  now = new Date(),
} = {}) {
  return (await readSalaryDate()) ?? getPeriodStart(now);
}

export function formatBudgetProgress({ budgetName, budgetAmount, budgetSpent, totalBudget, totalSpent }) {
  const remaining = roundMoney(budgetAmount - budgetSpent);
  const budgetStatus = remaining < 0
    ? `te pasaste $${formatMoney(-remaining)}`
    : `te queda ${budgetAmount > 0 ? Math.round((remaining / budgetAmount) * 100) : 0}%`;
  const totalShare = totalBudget > 0 ? ` (${Math.round((totalSpent / totalBudget) * 100)}%)` : "";
  return `${budgetName}: $${formatMoney(budgetSpent)} de $${formatMoney(budgetAmount)} · ${budgetStatus}\n` +
    `Total: $${formatMoney(totalSpent)} de $${formatMoney(totalBudget)}${totalShare}`;
}

// The expense is already saved: a failed progress read is reported but must not turn the confirmation into an error.
export async function readBudgetProgressLines(budgetId, {
  getBudgetProgress: readProgress = getBudgetProgress,
  getLatestSalaryDate: readSalaryDate = getLatestSalaryDate,
  reportOperation = defaultOperationReporter,
} = {}) {
  try {
    const progress = await readProgress(
      budgetId,
      await resolvePeriodStart({ getLatestSalaryDate: readSalaryDate }),
    );
    // Investments is savings, not spending, so it has no progress to show.
    if (!progress || progress.budgetName.toLowerCase() === "investments") return "";
    return `\n${formatBudgetProgress(progress)}`;
  } catch {
    await reportFailure(reportOperation, "budget_progress");
    return "";
  }
}

export async function reportFailure(reporter, operation) {
  try {
    await reporter({ operation, outcome: "failure" });
  } catch {
    // Operational reporting must never affect user-safe behavior.
  }
}

function encodeId(id) {
  return Buffer.from(id.replaceAll("-", ""), "hex").toString("base64url");
}

function decodeId(value) {
  if (!/^[A-Za-z0-9_-]{22}$/.test(value)) return null;
  const id = Buffer.from(value, "base64url");
  if (id.length !== 16 || id.toString("base64url") !== value) return null;
  const hex = id.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function encodeExpenseCallback(action, expenseId, budgetId) {
  return ["ex", action, encodeId(expenseId), budgetId && encodeId(budgetId)]
    .filter(Boolean)
    .join(".");
}

export function decodeExpenseCallback(data) {
  const [prefix, action, expense, budget, ...extra] = data.split(".");
  if (
    prefix !== "ex" ||
    !["recategorize", "set-category", "mark-extraordinary", "delete"].includes(action) ||
    extra.length ||
    !expense ||
    (action === "set-category") !== Boolean(budget)
  ) return null;
  const expenseId = decodeId(expense);
  const budgetId = budget ? decodeId(budget) : null;
  if (!expenseId || (budget && !budgetId)) return null;
  return { action, expenseId, budgetId };
}

function expenseActionKeyboard(expenseId, { isExtraordinary = false } = {}) {
  const buttons = [{
    text: "Cambiar",
    callback_data: encodeExpenseCallback("recategorize", expenseId),
  }];
  buttons.push({
    text: "Eliminar",
    callback_data: encodeExpenseCallback("delete", expenseId),
  });
  if (!isExtraordinary) {
    buttons.push({
      text: "*",
      callback_data: encodeExpenseCallback("mark-extraordinary", expenseId),
    });
  }
  return { reply_markup: { inline_keyboard: [buttons] } };
}

export function encodeIncomeCallback(action, incomeId) {
  return ["in", action, encodeId(incomeId)].join(".");
}

export function decodeIncomeCallback(data) {
  const [prefix, action, income, ...extra] = data.split(".");
  if (prefix !== "in" || action !== "delete" || extra.length || !income) return null;
  const incomeId = decodeId(income);
  return incomeId ? { action, incomeId } : null;
}

function incomeActionKeyboard(incomeId) {
  return {
    reply_markup: {
      inline_keyboard: [[{
        text: "Eliminar",
        callback_data: encodeIncomeCallback("delete", incomeId),
      }]],
    },
  };
}

export function encodeExtraordinaryExpenseCallback(action, confirmationId) {
  return ["xe", action, encodeId(confirmationId)].join(".");
}

export function decodeExtraordinaryExpenseCallback(data) {
  const [prefix, action, confirmation, ...extra] = data.split(".");
  if (prefix !== "xe" || !["confirm", "decline"].includes(action) || extra.length || !confirmation) return null;
  const confirmationId = decodeId(confirmation);
  return confirmationId ? { action, confirmationId } : null;
}

export function encodeMerchantCallback(action, sourceId, budgetId) {
  return ["tm", action, encodeId(sourceId), budgetId && encodeId(budgetId)]
    .filter(Boolean)
    .join(".");
}

export function decodeMerchantCallback(data) {
  const [prefix, action, source, budget, ...extra] = data.split(".");
  if (
    prefix !== "tm" ||
    !["select", "cancel"].includes(action) ||
    extra.length ||
    !source ||
    (action === "select") !== Boolean(budget)
  ) return null;
  const sourceId = decodeId(source);
  const budgetId = budget ? decodeId(budget) : null;
  if (!sourceId || (budget && !budgetId)) return null;
  return { action, sourceId, budgetId };
}

export function createMerchantSelectionPromptSender({
  ownerId = OWNER_ID,
  getBudgets: readBudgets = getBudgets,
  sendMessage = (...args) => new Api(process.env.TELEGRAM_TOKEN).sendMessage(...args),
} = {}) {
  return async (pending) => {
    const budgets = await readBudgets();
    const budgetButtons = [];
    for (let index = 0; index < budgets.length; index += 2) {
      budgetButtons.push(budgets.slice(index, index + 2).map((budget) => ({
        text: budget.name,
        callback_data: encodeMerchantCallback("select", pending.id, budget.id),
      })));
    }
    return sendMessage(
      ownerId,
      `Select a category for ${pending.merchant} ($${formatMoney(pending.amount)}):`,
      {
        reply_markup: {
          inline_keyboard: [
            ...budgetButtons,
            [{
              text: "Cancel",
              callback_data: encodeMerchantCallback("cancel", pending.id),
            }],
          ],
        },
      },
    );
  };
}

export function createIngestedExpenseNotifier({
  ownerId = OWNER_ID,
  sendMessage = (...args) => new Api(process.env.TELEGRAM_TOKEN).sendMessage(...args),
  readBudgetProgressLines: readProgressLines = readBudgetProgressLines,
} = {}) {
  return async ({ expenseId, description, amount, budgetId, budgetName, totalToday }) =>
    sendMessage(
      ownerId,
      formatIngestedExpenseConfirmation({
        description,
        amount,
        budgetName,
        totalToday,
        progressLines: await readProgressLines(budgetId),
      }),
      expenseActionKeyboard(expenseId),
    );
}

export function formatIngestedExpenseConfirmation({
  description,
  amount,
  budgetName,
  totalToday,
  progressLines = "",
}) {
  return `Cargado ✓\n${description}: $${formatMoney(amount)}\n` +
    `Categoría: ${budgetName}${progressLines}\nConsumo de hoy: $${formatMoney(totalToday)}`;
}

export async function processPendingExpense(pending, budget, dependencies) {
  await dependencies.saveMerchantMapping(pending.merchant, budget.id);
  const result = await dependencies.createIngestedExpenseAndGetTotalToday({
    description: pending.description,
    amount: pending.amount,
    budgetId: budget.id,
    ingestId: pending.ingestId,
    now: pending.createdAt,
  });
  await dependencies.markPendingIngestionProcessed(pending.id);
  return result;
}

export function registerMerchantMappingHandlers(composer, {
  getPendingIngestion: readPendingIngestion = getPendingIngestion,
  getBudgets: readBudgets = getBudgets,
  processPendingExpense: process = processPendingExpense,
  saveMerchantMapping: saveMapping = saveMerchantMapping,
  createIngestedExpenseAndGetTotalToday: writeExpense = createIngestedExpenseAndGetTotalToday,
  markPendingIngestionProcessed: markProcessed = markPendingIngestionProcessed,
  cancelPendingIngestion: cancelPending = cancelPendingIngestion,
  readBudgetProgressLines: readProgressLines = readBudgetProgressLines,
  reportOperation = defaultOperationReporter,
} = {}) {
  return composer.on("callback_query:data", async (ctx, next) => {
    const callback = decodeMerchantCallback(ctx.callbackQuery.data);
    if (!callback) return next();
    await ctx.answerCallbackQuery?.();

    const pending = await readPendingIngestion(callback.sourceId);
    if (callback.action === "cancel") {
      if (!pending || pending.status !== "pending") {
        return ctx.reply("This pending purchase is no longer available.");
      }
      try {
        await cancelPending(callback.sourceId);
        return ctx.reply("Pending purchase discarded.");
      } catch {
        await reportFailure(reportOperation, "pending_merchant_cancellation");
        return ctx.reply("Failed to discard pending purchase. Please try again.");
      }
    }

    const budgets = await readBudgets();
    const budget = budgets.find((item) => item.id === callback.budgetId);
    if (!pending || pending.status !== "pending" || !budget) {
      return ctx.reply("This pending purchase or budget is no longer available.");
    }

    try {
      const result = await process(pending, budget, {
        saveMerchantMapping: saveMapping,
        createIngestedExpenseAndGetTotalToday: writeExpense,
        markPendingIngestionProcessed: markProcessed,
      });
      if (!result.created) return ctx.reply("Este gasto ya estaba cargado.");
      return ctx.reply(
        formatIngestedExpenseConfirmation({
          description: pending.description,
          amount: pending.amount,
          budgetName: budget.name,
          totalToday: result.totalToday,
          progressLines: await readProgressLines(budget.id),
        }),
        expenseActionKeyboard(result.expenseId),
      );
    } catch {
      await reportFailure(reportOperation, "pending_merchant_processing");
      return ctx.reply("Failed to process pending purchases. Please try again.");
    }
  });
}

export function registerExpenseActionHandlers(composer, {
  getBudgets: readBudgets = getBudgets,
  deleteExpense: removeExpense = deleteExpense,
  markExpenseExtraordinary: markExtraordinary = markExpenseExtraordinary,
  recategorizeExpenseAndLearn: changeExpenseBudget = recategorizeExpenseAndLearn,
  reportOperation = defaultOperationReporter,
} = {}) {
  return composer.on("callback_query:data", async (ctx, next) => {
    const callback = decodeExpenseCallback(ctx.callbackQuery.data);
    if (!callback) return next();
    await ctx.answerCallbackQuery?.();

    try {
      if (callback.action === "delete") {
        await removeExpense(callback.expenseId);
        return ctx.reply("Gasto eliminado ✓");
      }

      if (callback.action === "mark-extraordinary") {
        await markExtraordinary(callback.expenseId);
        await ctx.editMessageReplyMarkup?.(expenseActionKeyboard(callback.expenseId, {
          isExtraordinary: true,
        }));
        return ctx.reply("Gasto marcado como extraordinario ✓");
      }

      const budgets = await readBudgets();
      if (callback.action === "recategorize") {
        return ctx.reply("Elegí la nueva categoría:", {
          reply_markup: {
            inline_keyboard: budgets.map((budget) => [{
              text: budget.name,
              callback_data: encodeExpenseCallback(
                "set-category",
                callback.expenseId,
                budget.id,
              ),
            }]),
          },
        });
      }

      const budget = budgets.find((item) => item.id === callback.budgetId);
      if (!budget) return ctx.reply("La categoría ya no está disponible.");
      try {
        await changeExpenseBudget(callback.expenseId, budget.id);
      } catch {
        await reportFailure(reportOperation, "correction_write");
        return ctx.reply("No pude actualizar ese gasto. Probá de nuevo.");
      }
      return ctx.reply(`Categoría actualizada a ${budget.name} ✓`);
    } catch {
      return ctx.reply("No pude actualizar ese gasto. Probá de nuevo.");
    }
  });
}

export function registerIncomeActionHandlers(composer, {
  deleteIncome: removeIncome = deleteIncome,
  reportOperation = defaultOperationReporter,
} = {}) {
  return composer.on("callback_query:data", async (ctx, next) => {
    const callback = decodeIncomeCallback(ctx.callbackQuery.data);
    if (!callback) return next();
    await ctx.answerCallbackQuery?.();

    try {
      await removeIncome(callback.incomeId);
    } catch {
      await reportFailure(reportOperation, "income_delete");
      return ctx.reply("No pude eliminar ese ingreso. Probá de nuevo.");
    }
    return ctx.reply("Ingreso eliminado ✓");
  });
}

export function registerExtraordinaryExpenseConfirmationHandlers(composer, {
  createExpenseAndGetTotalToday: writeExpense = createExpenseAndGetTotalToday,
  readBudgetProgressLines: readProgressLines = readBudgetProgressLines,
  reportOperation = defaultOperationReporter,
} = {}) {
  return composer.on("callback_query:data", async (ctx, next) => {
    const callback = decodeExtraordinaryExpenseCallback(ctx.callbackQuery.data);
    if (!callback) return next();
    await ctx.answerCallbackQuery?.();

    const pending = pendingExtraordinaryExpenseConfirmations.get(callback.confirmationId);
    if (!pending || pending.processing) return ctx.reply("Esta confirmación ya no está disponible.");

    pending.processing = true;
    try {
      const { expenseId, totalToday } = await writeExpense({
        ...pending.expense,
        isExtraordinary: callback.action === "confirm",
      });
      pendingExtraordinaryExpenseConfirmations.delete(callback.confirmationId);
      // Extraordinary expenses are left out of the budget numbers, so they show none.
      const progressLines = callback.action === "confirm"
        ? ""
        : await readProgressLines(pending.expense.budgetId);
      return ctx.reply(
        `Cargado ✓${progressLines}\nConsumo de hoy: $${formatMoney(totalToday)}`,
        expenseActionKeyboard(expenseId, { isExtraordinary: callback.action === "confirm" }),
      );
    } catch {
      pending.processing = false;
      await reportFailure(reportOperation, "extraordinary_expense_write");
      return ctx.reply("Something went wrong, try again.");
    }
  });
}

bot.use((ctx, next) => {
  if (ctx.from?.id !== OWNER_ID) return ctx.reply("Unauthorized");
  return next();
});
registerExpenseActionHandlers(bot);
registerIncomeActionHandlers(bot);
registerExtraordinaryExpenseConfirmationHandlers(bot);
registerMerchantMappingHandlers(bot);

bot.command("help", async (ctx) => {
  return ctx.reply(
    `Available commands:\n\n` +
      `*Log expense*\n` +
      `amount description\n` +
      `amount description | category\n\n` +
      `*Queries*\n` +
      `/balance <category> — remaining balance for a category\n` +
      `/budget <category> — how much you can spend per day\n` +
      `/budget <category> detail — expense list for the current period\n` +
      `/summary — all expenses this month\n` +
      `/average [maximum] — daily average for the last 7 days\n` +
      `/dashboard — open the read-only dashboard\n` +
      `/target [amount] — show or set the recurring daily target\n` +
      `/categories — available categories\n\n` +
      `*Management*\n` +
      `/new <name> <amount> — create a new category`,
    { parse_mode: "Markdown" },
  );
});

bot.command("categories", async (ctx) => {
  const budgets = await getBudgets();
  const lines = budgets.map((b) => `• ${b.name}`).join("\n");
  return ctx.reply(`Available categories:\n${lines}`);
});

bot.command("balance", async (ctx) => {
  const category = ctx.match.trim();
  if (!category) return ctx.reply("Usage: /balance <category>");

  const budgets = await getBudgets();
  const budget = budgets.find(
    (b) => b.name.toLowerCase() === category.toLowerCase(),
  );
  if (!budget) return ctx.reply(`Category '${category}' not found.`);

  const spent = await getPeriodSpent(budget.id, await resolvePeriodStart());
  const remaining = budget.amount - spent;
  return ctx.reply(
    `${budget.name}\nBudget: $${formatMoney(budget.amount)}\n` +
        `Spent: $${formatMoney(spent)}\nRemaining: $${formatMoney(remaining)}`,
  );
});

bot.command("summary", async (ctx) => {
  const [budgets, totals] = await Promise.all([
    getBudgets(),
    getMonthlyExpenses(),
  ]);
  return ctx.reply(formatMonthlySummary(budgets, totals));
});

export async function handleWeeklyAverage(ctx, {
  getExpensesInRange: readExpenses = getExpensesInRange,
  getTrailingWeeklyPeriod: getPeriod = getTrailingWeeklyPeriod,
} = {}) {
  const rawCap = ctx.match.trim();
  if (rawCap && !/^\d+(?:\.\d+)?$/.test(rawCap)) {
    return ctx.reply("Usage: /average [maximum per expense]");
  }
  const maxAmount = rawCap ? Number(rawCap) : null;
  if (maxAmount !== null && (!Number.isFinite(maxAmount) || maxAmount <= 0)) {
    return ctx.reply("Usage: /average [maximum per expense]");
  }
  const period = getPeriod();
  const totals = await readExpenses(
    period.start,
    period.end,
    maxAmount === null ? {} : { maxAmount },
  );
  const total = roundMoney(Object.values(totals).reduce((sum, amount) => sum + amount, 0));
  return ctx.reply(formatWeeklyAverage({ period, total, maxAmount }));
}

bot.command("average", handleWeeklyAverage);

export async function handleDashboardCommand(ctx, {
  webAppUrl = process.env.WEB_APP_URL ?? '',
} = {}) {
  if (!webAppUrl.trim()) {
    return ctx.reply("WEB_APP_URL is not configured.");
  }
  return ctx.reply(`Open the dashboard: ${webAppUrl}`);
}

bot.command("dashboard", handleDashboardCommand);

bot.command("target", handleTargetCommand);

export async function handleBudget(ctx, {
  getBudgets: readBudgets = getBudgets,
  getLatestSalaryDate: readSalaryDate = getLatestSalaryDate,
} = {}) {
  const parts = ctx.match.trim().split(/\s+/);
  if (!parts[0]) return ctx.reply("Usage: /budget <category> [detail]");

  const isDetail = parts[parts.length - 1] === "detail";
  const categoryName = isDetail
    ? parts.slice(0, -1).join(" ")
    : parts.join(" ");
  if (!categoryName) return ctx.reply("Usage: /budget <category> [detail]");

  const budgets = await readBudgets();
  const budget = budgets.find(
    (b) => b.name.toLowerCase() === categoryName.toLowerCase(),
  );
  if (!budget) return ctx.reply(`Category '${categoryName}' not found.`);

  const periodStart = await resolvePeriodStart({ getLatestSalaryDate: readSalaryDate });
  if (isDetail) {
    const expenses = await getCategoryExpenses(budget.id, periodStart);
    if (!expenses.length)
      return ctx.reply(`No expenses in ${budget.name} this period.`);
    const lines = expenses
      .map((e) => `• ${e.description} — $${formatMoney(e.amount)}`)
      .join("\n");
    return ctx.reply(`${budget.name} — detail:\n${lines}`);
  } else {
    const spent = await getPeriodSpent(budget.id, periodStart);
    const remaining = budget.amount - spent;
    const days = daysUntilPayday();
    const dailyAllowance = roundMoney(remaining / days);
    return ctx.reply(
      `${budget.name}\nRemaining: $${formatMoney(remaining)}\n` +
          `Days left: ${days}\n→ $${formatMoney(dailyAllowance)}/day`,
    );
  }
}

bot.command("budget", handleBudget);

bot.command("new", async (ctx) => {
  const parts = ctx.match.trim().split(/\s+/);
  if (parts.length < 2) return ctx.reply("Usage: /new <name> <amount>");

  const amount = Number(parts[parts.length - 1]);
  if (isNaN(amount)) return ctx.reply("Amount must be a number.");

  const name = parts.slice(0, -1).join(" ");
  await createBudget(name, amount);
  return ctx.reply(`✓ Category '${name}' created with $${formatMoney(amount)}`);
});

export async function handleExpenseMessage(ctx, {
  findBudgetId: readBudgetId = findBudgetId,
  findLearnedBudget: readLearnedBudget = findLearnedBudget,
  getBudgets: readBudgets = getBudgets,
  inferCategory: categorize = inferCategory,
  selectTopCandidate: selectCandidate = selectTopCandidate,
  createExpenseAndGetTotalToday: writeExpense = createExpenseAndGetTotalToday,
  createIncome: saveIncome = createIncome,
  readBudgetProgressLines: readProgressLines = readBudgetProgressLines,
  reportOperation = defaultOperationReporter,
} = {}) {
  try {
    const parsed = parseMessage(ctx.message.text);
    const { description, category } = parsed;
    const amount = roundMoney(parsed.amount);

    if (isIncomeDescription(description)) {
      if (amount <= 0) return ctx.reply("Income amount must be greater than 0.");
      let incomeId;
      try {
        incomeId = await saveIncome({ description, amount });
      } catch {
        await reportFailure(reportOperation, "income_write");
        return ctx.reply("Something went wrong, try again.");
      }
      const confirmation = `✓ Income recorded: $${formatMoney(amount)} · ${description}`;
      if (!incomeId) return ctx.reply(confirmation);
      return ctx.reply(confirmation, incomeActionKeyboard(incomeId));
    }

    let budgetId;
    let inferredCategoryName = null;

    if (category) {
      budgetId = await readBudgetId(category);
      if (!budgetId) {
        return ctx.reply(
          `Categoría '${category}' no encontrada. Revisá /categories.`,
        );
      }
    } else {
      const fingerprint = fingerprintDescription(description);
      let learnedBudget;
      try {
        learnedBudget = await readLearnedBudget(fingerprint);
      } catch {
        await reportFailure(reportOperation, "learned_lookup");
        return ctx.reply(GENERIC_SAFE_CATEGORY_RESPONSE);
      }
      if (learnedBudget) {
        budgetId = learnedBudget.id;
        inferredCategoryName = learnedBudget.name;
      } else {
        const budgets = await readBudgets();
        let candidates;
        try {
          candidates = await categorize({ description, amount, budgets });
        } catch {
          await reportFailure(reportOperation, "provider_lookup");
          return ctx.reply(GENERIC_SAFE_CATEGORY_RESPONSE);
        }

        const candidate = selectCandidate(candidates);
        if (!candidate) {
          return ctx.reply(buildLowConfidenceReply({
            originalText: ctx.message.text,
            candidates,
          }));
        }
        budgetId = candidate.budgetId;
        inferredCategoryName = candidate.categoryName;
      }
    }

    const categoryName = category ?? inferredCategoryName;
    const isInvestment = categoryName?.toLowerCase() === "investments";
    if (amount > 150 && !isInvestment) {
      const confirmationId = randomUUID();
      pendingExtraordinaryExpenseConfirmations.set(confirmationId, {
        expense: { description, amount, budgetId },
        processing: false,
      });
      return ctx.reply("¿Es un gasto extraordinario?", {
        reply_markup: {
          inline_keyboard: [[
            { text: "Sí", callback_data: encodeExtraordinaryExpenseCallback("confirm", confirmationId) },
            { text: "No", callback_data: encodeExtraordinaryExpenseCallback("decline", confirmationId) },
          ]],
        },
      });
    }

    let expenseId;
    let totalToday;
    try {
      ({ expenseId, totalToday } = await writeExpense({
        description,
        amount,
        budgetId,
        isExtraordinary: isInvestment,
      }));
    } catch {
      await reportFailure(reportOperation, "expense_write");
      return ctx.reply("Something went wrong, try again.");
    }
    const categoryLine = inferredCategoryName
      ? `\nCategoría: ${inferredCategoryName}`
      : "";
    const progressLines = await readProgressLines(budgetId, { reportOperation });
    return ctx.reply(
      `Cargado ✓${categoryLine}${progressLines}\nConsumo de hoy: $${formatMoney(totalToday)}`,
      expenseActionKeyboard(expenseId, { isExtraordinary: isInvestment }),
    );
  } catch (err) {
    if (
      err.message.startsWith("Format:") ||
      err.message.startsWith("Use:") ||
      err.message.includes("is not a valid amount")
    ) {
      return ctx.reply(err.message);
    }
    return ctx.reply("Something went wrong, try again.");
  }
}

export function createTimedMessageHandler(handler, {
  now = Date.now,
  log = (entry) => console.info(JSON.stringify(entry)),
} = {}) {
  return async (ctx) => {
    const startedAt = now();
    try {
      return await handler(ctx);
    } finally {
      // message.date has 1-second resolution, so queueLagMs is accurate to about ±1000ms.
      log({
        operation: "text_message",
        queueLagMs: startedAt - ctx.message.date * 1000,
        handlerMs: now() - startedAt,
      });
    }
  };
}

bot.on("message:text", createTimedMessageHandler(handleExpenseMessage));

export async function startBot({
  preflight = () => { assertRuntimeAndBackend(); assertRuntimeEnvironment(); },
  createBot = () => {
    const applicationBot = new Bot(process.env.TELEGRAM_TOKEN);
    applicationBot.use(bot);
    return applicationBot;
  },
  startWebApp = () => createMiniAppServer({ port: resolveWebAppPort() }).start(),
} = {}) {
  preflight();
  const bot = createBot();
  const webAppServer = startWebApp ? await startWebApp() : null;
  process.once("SIGINT", async () => {
    await webAppServer?.close?.();
    bot.stop();
  });
  process.once("SIGTERM", async () => {
    await webAppServer?.close?.();
    bot.stop();
  });
  while (true) {
    try {
      return await bot.start();
    } catch (error) {
      if (error?.error_code !== 409 && !String(error?.message ?? '').includes('Conflict: terminated by other getUpdates request')) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

if (isDirectExecution) {
  try {
    await startBot();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
