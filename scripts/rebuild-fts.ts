#!/usr/bin/env npx tsx
/** Fill the search index (bookmark_fts) from all posts. Runs daily; safe to run by hand any time. */
import prisma from '../lib/db'
import { rebuildFts } from '../lib/fts'

rebuildFts()
  .then((rows) => console.log(`rebuild-fts complete rows=${rows}`))
  .catch((err) => {
    console.error('rebuild-fts failed:', err)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
