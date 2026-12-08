const INCOME_KEYWORDS = new Set(['sueldo', 'salary', 'ingreso', 'income']);

function normalizeWord(word) {
  return word.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

export function isIncomeDescription(description) {
  const [firstWord = ''] = description.trim().split(/\s+/);
  return INCOME_KEYWORDS.has(normalizeWord(firstWord));
}
