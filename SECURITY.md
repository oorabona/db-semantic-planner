# Security Policy

## Supported Versions

Each package is versioned on its own. Security fixes go into the latest release of each package; earlier major versions do not receive them.

## Reporting a Vulnerability

We take security vulnerabilities seriously. If you discover a security issue, please report it responsibly.

### How to Report

1. **Do NOT** open a public GitHub issue for security vulnerabilities — public issues are NOT an appropriate channel for security reports.
2. Report vulnerabilities privately via GitHub's [Private vulnerability reporting](https://github.com/oorabona/db-semantic-planner/security/advisories/new).
3. Include as much detail as possible:
   - Description of the vulnerability
   - Steps to reproduce
   - Potential impact
   - Suggested fix (if any)

### What to Expect

- **Acknowledgment:** Within 48 hours of your report
- **Initial Assessment:** Within 7 days
- **Resolution Timeline:** Depends on severity
  - Critical: 24-48 hours
  - High: 7 days
  - Medium: 30 days
  - Low: Next release cycle

### Disclosure Policy

- We follow coordinated disclosure practices
- We will credit reporters (unless anonymity is requested)
- Public disclosure occurs after a fix is available

## Security Best Practices

When using db-semantic-planner in your applications:

### Input Validation

- Values given to the query builders, to `param()` and as `${value}` in the `orm.nql` tag are bound as parameters
- `literal()` and some constants written in NQL text are placed in the SQL as escaped constants. Never pass user input to `literal()`, and never build NQL text from user input: use `${value}`
- The text of `raw()` and `orm.sql()` is sent as written
- Schema and table names are validated against identifier patterns
- The library rejects invalid identifiers at compile time

### Multi-Tenant Isolation

- Use `withSchema()` for tenant isolation
- Schema names must match the pattern: `^[a-zA-Z_][a-zA-Z0-9_$]*$`
- Never pass user input directly as schema names without validation

### Logging

- Redact parameter values before logging them with `redactParams()` from `@dbsp/adapter-pgsql`
- Correlation IDs help trace queries without exposing sensitive data
- Never log raw SQL with interpolated user data

### Dependencies

- The third-party runtime dependencies for the PostgreSQL adapter are `pg` (official PostgreSQL driver) and `@pgsql/types` (PostgreSQL type definitions). The adapter also declares `@dbsp/core` and `@dbsp/types` as dependencies; these are first-party packages published separately from this same monorepo and are resolved by npm as standard package installs — they are not bundled.
- We regularly audit dependencies for vulnerabilities
- Run `pnpm audit` to check for known issues

## Security Features

| Feature | Description |
|---------|-------------|
| Parameterized queries | Values given to the builders, `param()` and `${value}` are bound, never concatenated |
| Identifier validation | Schema/table/column names validated |
| Type safety | TypeScript prevents many injection vectors |
| No raw SQL by default | `orm.sql()` requires an explicit execution terminal to submit caller-authored SQL |

## Scope

This security policy applies to:

- `@dbsp/types`
- `@dbsp/nql`
- `@dbsp/core`
- `@dbsp/adapter-pgsql`
- `@dbsp/cli`
- `@dbsp/mcp-server`

Third-party integrations and user application code are outside our scope.
