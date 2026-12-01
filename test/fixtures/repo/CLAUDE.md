# CLAUDE.md

This file gives Claude Code guidance for working in this repository.

## Project

Invoice API: a small Express + TypeScript service that issues and tracks invoices.
Postgres via Prisma. Deployed from `main` by CI.

## Commands

- `npm run dev` - start the API with hot reload on :3000
- `npm test` - run the Vitest suite
- `npm run lint` - ESLint + Prettier check
- `npm run typecheck` - tsc --noEmit

## Code style

- TypeScript strict mode. Never use `any`; use `unknown` and narrow it.
- No `console.log` in src/. Use the logger in `src/lib/logger.ts`.
- Prefer named exports. Don't use default exports.
- Keep functions small and focused; split anything over ~50 lines.
- Use early returns instead of nested if/else.

## Workflow

- Always run `npm test` before saying a task is done.
- Run the linter before you commit.
- Write a short, imperative commit message (e.g. "Add invoice PDF export").
- Ask before adding a new dependency.

## Do not touch

- `prisma/migrations/` is generated. Never edit migration files by hand; create a new migration with `npx prisma migrate dev`.
- Never commit `.env` or anything in `secrets/`.

## Git

- Never `git push --force`.
- Do not run `npm publish`; releases go through CI.
- This repo uses npm. Don't use `yarn` or `pnpm`.

## Communication

When you're unsure about a requirement, ask instead of guessing.
Explain what you changed in plain English at the end.
