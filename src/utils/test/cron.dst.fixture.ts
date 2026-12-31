import { nextCronRunMs } from '../cronTasks.js'

const [, , cron, from] = process.argv
if (!cron || !from) throw new Error('Expected expression and start time')
const next = nextCronRunMs(cron, Date.parse(from))
if (next === null) throw new Error('Expected a matching cron minute')
process.stdout.write(new Date(next).toISOString())
