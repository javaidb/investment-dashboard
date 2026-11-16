// Example template — copy to tfsa-personal.ts and fill in your actual CRA contribution room values.
// tfsa-personal.ts is gitignored and will not be committed.

export interface YearEntry { year: number; cumulative: number; annualLimit: number; }

const tfsaYearlyData: YearEntry[] = [
  { year: 2015, cumulative: 10000,  annualLimit: 10000 },
  { year: 2016, cumulative: 15500,  annualLimit: 5500  },
  { year: 2017, cumulative: 21000,  annualLimit: 5500  },
  { year: 2018, cumulative: 26500,  annualLimit: 5500  },
  { year: 2019, cumulative: 32500,  annualLimit: 6000  },
  { year: 2020, cumulative: 38500,  annualLimit: 6000  },
  { year: 2021, cumulative: 44500,  annualLimit: 6000  },
  { year: 2022, cumulative: 50500,  annualLimit: 6000  },
  { year: 2023, cumulative: 57000,  annualLimit: 6500  },
  { year: 2024, cumulative: 64000,  annualLimit: 7000  },
  { year: 2025, cumulative: 71000,  annualLimit: 7000  },
  { year: 2026, cumulative: 78000,  annualLimit: 7000  },
  // Add future years as CRA announces new limits
];

export default tfsaYearlyData;
