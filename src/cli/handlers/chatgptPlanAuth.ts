import { loginChatGPTPlan, listChatGPTPlanModels } from '../../services/api/chatgptPlan.js'
import { openBrowser } from '../../utils/browser.js'

export async function chatGPTPlanAuth(action: 'login' | 'models' | 'logout'): Promise<void> {
  try {
    if (action === 'login') {
      await loginChatGPTPlan(async url => {
        process.stderr.write('Continue with ChatGPT and grant “Use your ChatGPT plan” in your browser.\n')
        if (!await openBrowser(url)) process.stderr.write(url + '\n')
      })
      process.stderr.write('Connected. Run openclaude auth chatgpt-plan models to choose a model.\n')
    } else if (action === 'models') {
      for (const model of await listChatGPTPlanModels()) {
        process.stdout.write(model.apiName + '\t' + model.label + '\n')
      }
    } else {
      const { disconnectChatGPTPlan } = await import('../../utils/providerProfiles.js')
      const revoked = await disconnectChatGPTPlan()
      process.stderr.write(revoked
        ? 'ChatGPT plan disconnected.\n'
        : 'Signed out locally. Remote revocation was not confirmed. Disconnect the app in ChatGPT Settings.\n')
    }
  } catch (error) {
    process.stderr.write('ChatGPT plan: ' + (error as Error).message + '\n')
    process.exitCode = 1
  }
}
