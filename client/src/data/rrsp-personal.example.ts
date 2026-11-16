// Example template — copy to rrsp-personal.ts and fill in your actual CRA values.
// rrsp-personal.ts is gitignored and will not be committed.
// annualLimit = 18% of prior year earned income, capped at the government maximum
// cumulative  = total unused RRSP room at the START of this year (shown on CRA Notice of Assessment)

export interface RRSPYearEntry { year: number; annualLimit: number; cumulative: number; }

// Government RRSP deduction limits (max possible annualLimit each year):
// 2015: $24,930 | 2016: $25,370 | 2017: $26,010 | 2018: $26,230 | 2019: $26,500
// 2020: $27,230 | 2021: $27,830 | 2022: $29,210 | 2023: $30,780 | 2024: $31,560
// 2025: $32,490 | 2026: $32,490 (placeholder)

const rrspYearlyData: RRSPYearEntry[] = [
  { year: 2015, annualLimit: 24930, cumulative:  24930 },
  { year: 2016, annualLimit: 25370, cumulative:  50300 },
  { year: 2017, annualLimit: 26010, cumulative:  76310 },
  { year: 2018, annualLimit: 26230, cumulative: 102540 },
  { year: 2019, annualLimit: 26500, cumulative: 129040 },
  { year: 2020, annualLimit: 27230, cumulative: 156270 },
  { year: 2021, annualLimit: 27830, cumulative: 184100 },
  { year: 2022, annualLimit: 29210, cumulative: 213310 },
  { year: 2023, annualLimit: 30780, cumulative: 244090 },
  { year: 2024, annualLimit: 31560, cumulative: 275650 },
  { year: 2025, annualLimit: 32490, cumulative: 308140 },
  { year: 2026, annualLimit: 32490, cumulative: 340630 },
  // Add future years as CRA announces new limits
];

export default rrspYearlyData;
