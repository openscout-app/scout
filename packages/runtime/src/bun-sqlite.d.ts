import "bun:sqlite";

// Retain the one-argument row shorthand without redeclaring Bun's Statement
// or Database classes. Merging a second Statement<T> loses the return type.
declare module "bun:sqlite" {
  interface Database {
    query<Row>(sql: string): Statement<Row>;
  }
}
