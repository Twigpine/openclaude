import * as React from 'react'
import { Box, Text } from '../ink.js'
import { useKeybinding } from '../keybindings/useKeybinding.js'
import { openBrowser } from '../utils/browser.js'
import { Select } from './CustomSelect/index.js'

export function ChatGPTPlanSetup({ onBack, onSelect }: {
  onBack: () => void
  onSelect: (model: string) => void
}): React.ReactNode {
  const [message, setMessage] = React.useState('Checking ChatGPT plan sign-in…')
  const [models, setModels] = React.useState<{ value: string; label: string }[]>([])
  useKeybinding('confirm:no', onBack, { isActive: models.length === 0 })

  React.useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function connect() {
      const plan = await import('../services/api/chatgptPlan.js')
      if (await plan.chatGPTPlanLoginError()) {
        signal.throwIfAborted()
        setMessage('Grant “Use your ChatGPT plan” in your browser.')
        await plan.loginChatGPTPlan(async url => {
          if (!await openBrowser(url) && !signal.aborted) {
            setMessage('Open this link in your browser to continue:\n' + url)
          }
        }, signal)
      }
      signal.throwIfAborted()
      setMessage('Loading models for your ChatGPT plan…')
      const catalog = await plan.listChatGPTPlanModels()
      if (!catalog.length) throw new Error('No models are available for this ChatGPT plan.')
      if (!signal.aborted) {
        setModels(catalog.map(model => ({ value: model.apiName, label: model.label })))
      }
    }
    void connect().catch(error => {
      if (!signal.aborted) setMessage(error instanceof Error ? error.message : String(error))
    })
    return () => controller.abort()
  }, [])

  return (
    <Box flexDirection="column" gap={1}>
      <Text bold color="remember">ChatGPT plan</Text>
      {models.length ? (
        <>
          <Text>Choose a model to use with your ChatGPT plan.</Text>
          <Select options={models} onChange={onSelect} onCancel={onBack} />
        </>
      ) : (
        <>
          <Text>{message}</Text>
          <Text dimColor>Esc to go back</Text>
        </>
      )}
    </Box>
  )
}
