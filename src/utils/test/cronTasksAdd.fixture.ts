// One of several processes that add tasks to the same project.
import { setProjectRoot } from '../../bootstrap/state.js'
import { addCronTask } from '../cronTasks.js'

const [root, name, count] = process.argv.slice(2)
setProjectRoot(root!)
for (let i = 0; i < Number(count); i++) {
  await addCronTask('0 9 1 1 *', `${name}-${i}`, true, true)
}
