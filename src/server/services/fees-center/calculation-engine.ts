/**
 * FEES CENTER — DETERMINISTIC COMMISSION & FEE CALCULATION ENGINE
 *
 * Uses fixed-precision scaled integer arithmetic (scale = 10^6) to avoid
 * IEEE-754 floating-point drift on monetary values.
 * Includes a safe, deterministic formula evaluator (shunting-yard + RPN)
 * that never executes arbitrary JS or SQL.
 */

export type CalculationMethod =
  | 'PERCENTAGE'
  | 'FIXED'
  | 'TIERED'
  | 'CAPPED_PERCENTAGE'
  | 'CONTROLLED_FORMULA';

export type CalculationBase =
  | 'MONTHLY_RENT'
  | 'ANNUAL_RENT'
  | 'TOTAL_CONTRACT_VALUE'
  | 'FIRST_MONTH_RENT'
  | 'COLLECTED_AMOUNT'
  | 'OUTSTANDING_AMOUNT'
  | 'UTILITY_AMOUNT'
  | 'FIXED_AMOUNT';

export type FeeFrequency = 'ONCE' | 'MONTHLY' | 'PER_PAYMENT' | 'PER_INSTALLMENT';

export type RoundingMethod = 'HALF_UP' | 'FLOOR' | 'CEIL' | 'BANKERS';

export type PayerPartyType = 'OWNER' | 'TENANT' | 'AGENT';

export interface TierBracket {
  minAmount: number;
  maxAmount: number | null;
  rate?: number; // e.g. 0.05 for 5%
  fixedAmount?: number;
}

export interface PayerAllocationRule {
  partyType: PayerPartyType;
  partyId?: string;
  allocationType: 'PERCENTAGE' | 'FIXED';
  value: number; // if PERCENTAGE: 0..100 (or 0..1 normalized); if FIXED: exact amount
}

export interface CalculationInput {
  calculationMethod: CalculationMethod;
  calculationBase: CalculationBase;
  frequency?: FeeFrequency;
  rate?: number | string | null; // e.g., 0.03 (3%) or 3 (if > 1, normalized if specified, or standard decimal 0.03)
  fixedAmount?: number | string | null;
  minAmount?: number | string | null;
  capAmount?: number | string | null;
  tiersConfig?: TierBracket[] | null;
  formulaExpression?: string | null;
  currency?: string;
  roundingMethod?: RoundingMethod;
  policyVersion?: string;
  payerAllocations?: PayerAllocationRule[];
  // Deal / Context values
  values: {
    monthlyRent?: number | string;
    annualRent?: number | string;
    totalContractValue?: number | string;
    firstMonthRent?: number | string;
    collectedAmount?: number | string;
    outstandingAmount?: number | string;
    utilityAmount?: number | string;
    fixedAmount?: number | string;
    contractMonths?: number;
  };
}

export interface PayerObligationPreview {
  partyType: PayerPartyType;
  partyId?: string;
  allocationType: 'PERCENTAGE' | 'FIXED';
  allocationValue: number;
  obligatedAmount: string;
  currency: string;
}

export interface CalculationResult {
  inputValues: Record<string, number>;
  calculationMethod: CalculationMethod;
  calculationBase: CalculationBase;
  frequency: FeeFrequency;
  resolvedBaseAmount: string;
  rate: string | null;
  rawResult: string;
  result: string;
  currency: string;
  roundingMethod: RoundingMethod;
  appliedPolicyVersion: string;
  payerObligations: PayerObligationPreview[];
}

const SCALE = 1_000_000n; // 6 decimal places internal precision

export class FixedDecimal {
  static toScaled(val: number | string | null | undefined): bigint {
    if (val === null || val === undefined || val === '') return 0n;
    const str = String(val).trim();
    if (!/^-?\d+(\.\d+)?$/.test(str)) {
      const num = Number(str);
      if (!Number.isFinite(num)) throw new Error(`Invalid numeric value: ${val}`);
      return BigInt(Math.round(num * 1_000_000));
    }
    const negative = str.startsWith('-');
    const clean = negative ? str.slice(1) : str;
    const [intPart, fracPart = ''] = clean.split('.');
    const paddedFrac = (fracPart + '000000').slice(0, 6);
    const result = BigInt(intPart) * SCALE + BigInt(paddedFrac);
    return negative ? -result : result;
  }

  static roundToCurrency(
    scaled: bigint,
    currency: string = 'USD',
    method: RoundingMethod = 'HALF_UP'
  ): string {
    const decimals = currency === 'IQD' ? 0 : 2;
    const factor = decimals === 0 ? 1_000_000n : 10_000n; // 10^(6 - decimals)
    const isNeg = scaled < 0n;
    const abs = isNeg ? -scaled : scaled;
    const quotient = abs / factor;
    const remainder = abs % factor;
    const half = factor / 2n;

    let rounded = quotient;
    switch (method) {
      case 'FLOOR':
        rounded = isNeg && remainder > 0n ? quotient + 1n : quotient;
        break;
      case 'CEIL':
        rounded = !isNeg && remainder > 0n ? quotient + 1n : quotient;
        break;
      case 'BANKERS':
        if (remainder > half) {
          rounded = quotient + 1n;
        } else if (remainder === half) {
          rounded = quotient % 2n === 0n ? quotient : quotient + 1n;
        }
        break;
      case 'HALF_UP':
      default:
        if (remainder >= half) {
          rounded = quotient + 1n;
        }
        break;
    }

    const signed = isNeg ? -rounded : rounded;
    if (decimals === 0) {
      return signed.toString();
    }
    const signStr = signed < 0n ? '-' : '';
    const absRounded = signed < 0n ? -signed : signed;
    const whole = absRounded / 100n;
    const cents = (absRounded % 100n).toString().padStart(2, '0');
    return `${signStr}${whole.toString()}.${cents}`;
  }

  static formatScaled(scaled: bigint, decimals: number = 4): string {
    const isNeg = scaled < 0n;
    const abs = isNeg ? -scaled : scaled;
    const whole = abs / SCALE;
    const frac = (abs % SCALE).toString().padStart(6, '0').slice(0, decimals);
    return `${isNeg ? '-' : ''}${whole.toString()}.${frac}`;
  }
}

/**
 * Normalize rate:
 * Supports both decimal ratios (e.g., 0.03 for 3%) and percentage numbers (e.g., 3 for 3% if > 1).
 * Rates <= 1 are treated as ratios (0.03 = 3%). Rates > 1 up to 100 are divided by 100.
 */
export function normalizeRate(rateInput: number | string | null | undefined): number {
  if (rateInput === null || rateInput === undefined || rateInput === '') return 0;
  const num = Number(rateInput);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error('Commission rate must be a non-negative finite number');
  }
  if (num > 100) {
    throw new Error('Commission rate cannot exceed 100%');
  }
  return num > 1 ? num / 100 : num;
}

/**
 * Safe, deterministic formula evaluator.
 * Allowed identifiers:
 *   monthly_rent, annual_rent, total_contract_value, first_month_rent,
 *   collected_amount, outstanding_amount, utility_amount, fixed_amount,
 *   contract_months, base_amount, rate
 * Allowed functions:
 *   min(a, b), max(a, b)
 * Allowed operators:
 *   +, -, *, /, (, ), ,
 */
export function evaluateControlledFormula(
  expression: string,
  variables: Record<string, number>
): number {
  if (!expression || typeof expression !== 'string') {
    throw new Error('Formula expression is required for CONTROLLED_FORMULA method');
  }
  if (expression.length > 300) {
    throw new Error('Formula expression exceeds maximum allowed length (300 chars)');
  }

  // Strictly whitelist characters: alphanumeric, underscore, whitespace, ., +, -, *, /, (, ), ,
  if (!/^[a-zA-Z0-9_.\s+\-*/(),]+$/.test(expression)) {
    throw new Error('Formula contains forbidden characters');
  }

  const allowedVars = new Set([
    'monthly_rent',
    'annual_rent',
    'total_contract_value',
    'first_month_rent',
    'collected_amount',
    'outstanding_amount',
    'utility_amount',
    'fixed_amount',
    'contract_months',
    'base_amount',
    'rate',
  ]);
  const allowedFuncs = new Set(['min', 'max']);

  // Tokenize
  const tokenRegex = /\s*([a-zA-Z_][a-zA-Z0-9_]*|\d+(?:\.\d+)?|[+\-*/(),])\s*/g;
  const tokens: string[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(expression)) !== null) {
    if (match.index !== lastIndex) {
      throw new Error(`Invalid syntax in formula near index ${lastIndex}`);
    }
    tokens.push(match[1]);
    lastIndex = tokenRegex.lastIndex;
  }
  if (lastIndex !== expression.length || tokens.length === 0) {
    throw new Error('Invalid formula expression');
  }

  // Recursive descent parser for safe arithmetic + min/max
  let pos = 0;

  function peek(): string | undefined {
    return tokens[pos];
  }

  function consume(expected?: string): string {
    const tok = tokens[pos];
    if (expected && tok !== expected) {
      throw new Error(`Expected '${expected}' but got '${tok || 'EOF'}'`);
    }
    pos++;
    return tok;
  }

  function parseExpression(): number {
    let left = parseTerm();
    while (peek() === '+' || peek() === '-') {
      const op = consume();
      const right = parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseTerm(): number {
    let left = parseFactor();
    while (peek() === '*' || peek() === '/') {
      const op = consume();
      const right = parseFactor();
      if (op === '/') {
        if (right === 0) throw new Error('Division by zero in formula');
        left = left / right;
      } else {
        left = left * right;
      }
    }
    return left;
  }

  function parseFactor(): number {
    const tok = peek();
    if (!tok) throw new Error('Unexpected end of formula');

    if (tok === '+') {
      consume();
      return parseFactor();
    }
    if (tok === '-') {
      consume();
      return -parseFactor();
    }
    if (tok === '(') {
      consume('(');
      const val = parseExpression();
      consume(')');
      return val;
    }
    if (/^\d+(\.\d+)?$/.test(tok)) {
      consume();
      return parseFloat(tok);
    }
    if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tok)) {
      const ident = consume().toLowerCase();
      if (peek() === '(') {
        if (!allowedFuncs.has(ident)) {
          throw new Error(`Forbidden function in formula: ${ident}`);
        }
        consume('(');
        const arg1 = parseExpression();
        consume(',');
        const arg2 = parseExpression();
        consume(')');
        return ident === 'min' ? Math.min(arg1, arg2) : Math.max(arg1, arg2);
      }
      if (!allowedVars.has(ident)) {
        throw new Error(`Unknown or forbidden variable in formula: ${ident}`);
      }
      return Number(variables[ident] ?? 0);
    }

    throw new Error(`Unexpected token in formula: ${tok}`);
  }

  const result = parseExpression();
  if (pos !== tokens.length) {
    throw new Error(`Unexpected trailing token in formula: ${tokens[pos]}`);
  }
  if (!Number.isFinite(result) || result < 0) {
    throw new Error('Formula evaluated to an invalid or negative amount');
  }
  return result;
}

export class CommissionCalculationEngine {
  /**
   * Resolves the numeric base amount from the input context based on CalculationBase.
   */
  static resolveBaseAmount(base: CalculationBase, values: CalculationInput['values'], fallbackFixed?: number | string | null): number {
    const monthlyRent = Number(values.monthlyRent ?? 0);
    const contractMonths = Number(values.contractMonths ?? 12);
    const annualRent = values.annualRent !== undefined ? Number(values.annualRent) : monthlyRent * 12;
    const totalContractValue =
      values.totalContractValue !== undefined ? Number(values.totalContractValue) : monthlyRent * contractMonths;
    const firstMonthRent =
      values.firstMonthRent !== undefined ? Number(values.firstMonthRent) : monthlyRent;
    const collectedAmount = Number(values.collectedAmount ?? 0);
    const outstandingAmount = Number(values.outstandingAmount ?? 0);
    const utilityAmount = Number(values.utilityAmount ?? 0);
    const fixedAmt = Number(values.fixedAmount ?? fallbackFixed ?? 0);

    switch (base) {
      case 'MONTHLY_RENT':
        return monthlyRent;
      case 'ANNUAL_RENT':
        return annualRent;
      case 'TOTAL_CONTRACT_VALUE':
        return totalContractValue;
      case 'FIRST_MONTH_RENT':
        return firstMonthRent;
      case 'COLLECTED_AMOUNT':
        return collectedAmount;
      case 'OUTSTANDING_AMOUNT':
        return outstandingAmount;
      case 'UTILITY_AMOUNT':
        return utilityAmount;
      case 'FIXED_AMOUNT':
        return fixedAmt;
      default:
        throw new Error(`Unsupported calculation base: ${base}`);
    }
  }

  /**
   * Pure, deterministic calculation of a fee/commission and its payer allocations.
   */
  static calculate(input: CalculationInput): CalculationResult {
    const currency = (input.currency || 'USD').toUpperCase();
    const roundingMethod: RoundingMethod = input.roundingMethod || 'HALF_UP';
    const frequency: FeeFrequency = input.frequency || 'ONCE';
    const policyVersion = input.policyVersion || 'v1';

    const monthlyRent = Number(input.values?.monthlyRent ?? 0);
    const contractMonths = Number(input.values?.contractMonths ?? 12);
    const annualRent =
      input.values?.annualRent !== undefined ? Number(input.values.annualRent) : monthlyRent * 12;
    const totalContractValue =
      input.values?.totalContractValue !== undefined
        ? Number(input.values.totalContractValue)
        : monthlyRent * contractMonths;
    const firstMonthRent =
      input.values?.firstMonthRent !== undefined ? Number(input.values.firstMonthRent) : monthlyRent;
    const collectedAmount = Number(input.values?.collectedAmount ?? 0);
    const outstandingAmount = Number(input.values?.outstandingAmount ?? 0);
    const utilityAmount = Number(input.values?.utilityAmount ?? 0);
    const fixedValue = Number(input.values?.fixedAmount ?? input.fixedAmount ?? 0);

    const baseAmount = this.resolveBaseAmount(input.calculationBase, input.values || {}, input.fixedAmount);
    if (!Number.isFinite(baseAmount) || baseAmount < 0) {
      throw new Error('Resolved base amount cannot be negative or non-finite');
    }

    const baseScaled = FixedDecimal.toScaled(baseAmount);
    let normalizedRate: number | null = null;
    let rawScaled = 0n;

    switch (input.calculationMethod) {
      case 'PERCENTAGE': {
        normalizedRate = normalizeRate(input.rate);
        const rateScaled = FixedDecimal.toScaled(normalizedRate);
        rawScaled = (baseScaled * rateScaled) / SCALE;
        break;
      }

      case 'FIXED': {
        const fixedNum = Number(input.fixedAmount ?? input.values?.fixedAmount ?? 0);
        if (!Number.isFinite(fixedNum) || fixedNum < 0) {
          throw new Error('Fixed amount must be a non-negative number');
        }
        rawScaled = FixedDecimal.toScaled(fixedNum);
        break;
      }

      case 'CAPPED_PERCENTAGE': {
        normalizedRate = normalizeRate(input.rate);
        const rateScaled = FixedDecimal.toScaled(normalizedRate);
        rawScaled = (baseScaled * rateScaled) / SCALE;

        if (input.minAmount !== undefined && input.minAmount !== null && input.minAmount !== '') {
          const minScaled = FixedDecimal.toScaled(input.minAmount);
          if (rawScaled < minScaled) rawScaled = minScaled;
        }
        if (input.capAmount !== undefined && input.capAmount !== null && input.capAmount !== '') {
          const capScaled = FixedDecimal.toScaled(input.capAmount);
          if (rawScaled > capScaled) rawScaled = capScaled;
        }
        break;
      }

      case 'TIERED': {
        const tiers = input.tiersConfig || [];
        if (!Array.isArray(tiers) || tiers.length === 0) {
          throw new Error('tiersConfig array is required for TIERED calculation method');
        }
        const sortedTiers = [...tiers].sort((a, b) => a.minAmount - b.minAmount);
        let accumulatedScaled = 0n;

        for (const tier of sortedTiers) {
          const min = Number(tier.minAmount || 0);
          const max = tier.maxAmount !== null && tier.maxAmount !== undefined ? Number(tier.maxAmount) : Infinity;
          if (baseAmount > min) {
            const taxableInTier = Math.max(0, Math.min(baseAmount, max) - min);
            if (tier.fixedAmount !== undefined && tier.fixedAmount !== null) {
              accumulatedScaled += FixedDecimal.toScaled(tier.fixedAmount);
            } else if (tier.rate !== undefined && tier.rate !== null) {
              const tierRate = normalizeRate(tier.rate);
              const tierBaseScaled = FixedDecimal.toScaled(taxableInTier);
              const tierRateScaled = FixedDecimal.toScaled(tierRate);
              accumulatedScaled += (tierBaseScaled * tierRateScaled) / SCALE;
            }
          }
        }
        rawScaled = accumulatedScaled;
        break;
      }

      case 'CONTROLLED_FORMULA': {
        normalizedRate = input.rate !== undefined && input.rate !== null ? normalizeRate(input.rate) : 0;
        const evaluated = evaluateControlledFormula(input.formulaExpression || '', {
          monthly_rent: monthlyRent,
          annual_rent: annualRent,
          total_contract_value: totalContractValue,
          first_month_rent: firstMonthRent,
          collected_amount: collectedAmount,
          outstanding_amount: outstandingAmount,
          utility_amount: utilityAmount,
          fixed_amount: fixedValue,
          contract_months: contractMonths,
          base_amount: baseAmount,
          rate: normalizedRate,
        });
        rawScaled = FixedDecimal.toScaled(evaluated);
        break;
      }

      default:
        throw new Error(`Unsupported calculation method: ${input.calculationMethod}`);
    }

    const finalResultStr = FixedDecimal.roundToCurrency(rawScaled, currency, roundingMethod);
    const finalResultNum = Number(finalResultStr);
    const finalResultScaled = FixedDecimal.toScaled(finalResultStr);

    // Resolve Payer Allocations and enforce that total allocation equals fee amount
    const allocations: PayerAllocationRule[] =
      input.payerAllocations && input.payerAllocations.length > 0
        ? input.payerAllocations
        : [{ partyType: 'OWNER', allocationType: 'PERCENTAGE', value: 100 }];

    const payerObligations = this.allocatePayerObligations(
      finalResultScaled,
      finalResultNum,
      allocations,
      currency,
      roundingMethod
    );

    return {
      inputValues: {
        monthlyRent,
        annualRent,
        totalContractValue,
        firstMonthRent,
        collectedAmount,
        outstandingAmount,
        utilityAmount,
        fixedAmount: fixedValue,
        contractMonths,
      },
      calculationMethod: input.calculationMethod,
      calculationBase: input.calculationBase,
      frequency,
      resolvedBaseAmount: FixedDecimal.roundToCurrency(baseScaled, currency, roundingMethod),
      rate: normalizedRate !== null ? normalizedRate.toFixed(6) : null,
      rawResult: FixedDecimal.formatScaled(rawScaled, 4),
      result: finalResultStr,
      currency,
      roundingMethod,
      appliedPolicyVersion: policyVersion,
      payerObligations,
    };
  }

  /**
   * Validates and computes exact payer obligations from percentage or fixed rules.
   * Ensures the sum of payer obligations equals the exact fee amount.
   */
  static allocatePayerObligations(
    totalScaled: bigint,
    totalAmount: number,
    rules: PayerAllocationRule[],
    currency: string,
    roundingMethod: RoundingMethod
  ): PayerObligationPreview[] {
    if (!rules || rules.length === 0) {
      throw new Error('At least one payer allocation is required');
    }

    const isAllPercentage = rules.every((r) => r.allocationType === 'PERCENTAGE');
    const isAllFixed = rules.every((r) => r.allocationType === 'FIXED');

    if (isAllPercentage) {
      // Allow either 0..100 sum = 100 or 0..1 sum = 1
      const rawSum = rules.reduce((acc, r) => acc + Number(r.value), 0);
      const isRatio = rawSum <= 1.0001 && rules.every((r) => r.value <= 1);
      const normalizedPercentages = rules.map((r) => (isRatio ? Number(r.value) * 100 : Number(r.value)));
      const pctSum = normalizedPercentages.reduce((acc, v) => acc + v, 0);

      if (Math.abs(pctSum - 100) > 0.01) {
        throw new Error(`Total percentage payer allocation must equal 100% (got ${pctSum}%)`);
      }

      let allocatedSumScaled = 0n;
      const obligations: PayerObligationPreview[] = [];

      for (let i = 0; i < rules.length; i++) {
        const rule = rules[i];
        const pct = normalizedPercentages[i];
        if (pct < 0) throw new Error('Payer allocation percentage cannot be negative');

        let itemStr: string;
        if (i === rules.length - 1) {
          // Last party absorbs any sub-cent rounding residual so sum == totalAmount
          const remainingScaled = totalScaled - allocatedSumScaled;
          itemStr = FixedDecimal.roundToCurrency(remainingScaled, currency, roundingMethod);
        } else {
          const shareScaled = (totalScaled * FixedDecimal.toScaled(pct / 100)) / SCALE;
          itemStr = FixedDecimal.roundToCurrency(shareScaled, currency, roundingMethod);
          allocatedSumScaled += FixedDecimal.toScaled(itemStr);
        }

        obligations.push({
          partyType: rule.partyType,
          partyId: rule.partyId,
          allocationType: 'PERCENTAGE',
          allocationValue: pct,
          obligatedAmount: itemStr,
          currency,
        });
      }
      return obligations;
    }

    if (isAllFixed) {
      const fixedSum = rules.reduce((acc, r) => acc + Number(r.value), 0);
      const tolerance = currency === 'IQD' ? 1 : 0.01;
      if (Math.abs(fixedSum - totalAmount) > tolerance) {
        throw new Error(
          `Total fixed payer allocation (${fixedSum}) must equal the calculated fee amount (${totalAmount})`
        );
      }

      return rules.map((rule) => {
        if (Number(rule.value) < 0) throw new Error('Fixed payer allocation cannot be negative');
        const itemScaled = FixedDecimal.toScaled(rule.value);
        return {
          partyType: rule.partyType,
          partyId: rule.partyId,
          allocationType: 'FIXED',
          allocationValue: Number(rule.value),
          obligatedAmount: FixedDecimal.roundToCurrency(itemScaled, currency, roundingMethod),
          currency,
        };
      });
    }

    // Mixed fixed + percentage (where percentage is of total or remainder)
    let runningScaled = 0n;
    const obligations: PayerObligationPreview[] = [];
    for (const rule of rules) {
      if (Number(rule.value) < 0) throw new Error('Payer allocation value cannot be negative');
      let itemStr: string;
      if (rule.allocationType === 'FIXED') {
        const s = FixedDecimal.toScaled(rule.value);
        itemStr = FixedDecimal.roundToCurrency(s, currency, roundingMethod);
      } else {
        const pct = rule.value <= 1 ? rule.value * 100 : rule.value;
        const s = (totalScaled * FixedDecimal.toScaled(pct / 100)) / SCALE;
        itemStr = FixedDecimal.roundToCurrency(s, currency, roundingMethod);
      }
      runningScaled += FixedDecimal.toScaled(itemStr);
      obligations.push({
        partyType: rule.partyType,
        partyId: rule.partyId,
        allocationType: rule.allocationType,
        allocationValue: Number(rule.value),
        obligatedAmount: itemStr,
        currency,
      });
    }

    const diff = totalScaled - runningScaled;
    const toleranceScaled = currency === 'IQD' ? 1_000_000n : 10_000n;
    if (diff < -toleranceScaled || diff > toleranceScaled) {
      throw new Error(
        `Total mixed payer allocation (${FixedDecimal.roundToCurrency(runningScaled, currency, roundingMethod)}) must equal fee amount (${FixedDecimal.roundToCurrency(totalScaled, currency, roundingMethod)})`
      );
    }
    return obligations;
  }
}

