import { c as _c } from "react-compiler-runtime";
import React from 'react';
import { envDynamic } from 'src/utils/envDynamic.js';
import { Box, Text } from '../ink.js';
import { useKeybindings } from '../keybindings/useKeybinding.js';
import { getGlobalConfig, saveGlobalConfig } from '../utils/config.js';
import { env } from '../utils/env.js';
import { getTerminalIdeType, type IDEExtensionInstallationStatus, type IdeType, isJetBrainsIde, isVSCodeIde, toIDEDisplayName } from '../utils/ide.js';
import { Dialog } from './design-system/Dialog.js';
interface Props {
  onDone: () => void;
  installationStatus: IDEExtensionInstallationStatus | null;
  selectedIdeType?: IdeType | null;
}
export function IdeOnboardingDialog({ onDone, installationStatus, selectedIdeType }: Props) {
  const $ = _c(6);
  const ideType = selectedIdeType ?? installationStatus?.ideType ?? getTerminalIdeType();
  let acknowledge;
  if ($[0] !== onDone || $[1] !== ideType) {
    acknowledge = () => {
      markDialogAsShown(ideType);
      onDone();
    };
    $[0] = onDone;
    $[1] = ideType;
    $[2] = acknowledge;
  } else {
    acknowledge = $[2];
  }
  let keybindings;
  if ($[3] !== acknowledge) {
    keybindings = {
      'confirm:yes': acknowledge,
      'confirm:no': acknowledge,
    };
    $[3] = acknowledge;
    $[4] = keybindings;
  } else {
    keybindings = $[4];
  }
  let keybindingOptions;
  if ($[5] === Symbol.for('react.memo_cache_sentinel')) {
    keybindingOptions = { context: 'Confirmation' };
    $[5] = keybindingOptions;
  } else {
    keybindingOptions = $[5];
  }
  useKeybindings(keybindings, keybindingOptions);

  const isJetBrains = isJetBrainsIde(ideType);
  const ideName = toIDEDisplayName(ideType);
  const installedVersion = installationStatus?.ideType === ideType
    ? installationStatus.installedVersion
    : undefined;
  const pluginOrExtension = isJetBrains ? 'plugin' : 'extension';
  const mentionShortcut = env.platform === 'darwin' ? 'Cmd+Option+K' : 'Ctrl+Alt+K';
  const title = <><Text color="claude">✻ </Text><Text>Welcome to OpenClaude for {ideName}</Text></>;
  const subtitle = installedVersion
    ? `installed ${pluginOrExtension} v${installedVersion}`
    : undefined;

  const tips = isJetBrains ? (
    <Box flexDirection="column" gap={1}>
      <Text>• Claude has context of <Text color="suggestion">⧉ open files</Text> and <Text color="suggestion">⧉ selected lines</Text></Text>
      <Text>• Review Claude Code&apos;s changes <Text color="diffAddedWord">+11</Text> <Text color="diffRemovedWord">-22</Text> in the comfort of your IDE</Text>
      <Text>• Cmd+Esc<Text dimColor={true}> for Quick Launch</Text></Text>
      <Text>• {mentionShortcut}<Text dimColor={true}> to reference files or lines in your input</Text></Text>
    </Box>
  ) : (
    <Box flexDirection="column" gap={1}>
      <Text>• Click the <Text color="suggestion">OpenClaude</Text> icon in the Activity Bar to open Control Center and Chat</Text>
      <Text>• <Text color="suggestion">OpenClaude: Launch in Terminal</Text> starts from the active file&apos;s directory; workspace-relative launch commands use the workspace root</Text>
      <Text>• <Text color="suggestion">OpenClaude: Launch in Workspace Root</Text> starts from the workspace root</Text>
      <Text>• Use Control Center to check provider status and settings</Text>
    </Box>
  );

  return <>
    <Dialog title={title} subtitle={subtitle} color="ide" onCancel={acknowledge} hideInputGuide={true}>{tips}</Dialog>
    <Box paddingX={1}><Text dimColor={true} italic={true}>Press Enter to continue</Text></Box>
  </>;
}
export function hasIdeOnboardingDialogBeenShown(
  ideType: IdeType | null = getTerminalIdeType(),
): boolean {
  const config = getGlobalConfig();
  const terminal = getOnboardingTerminalKey(ideType);
  return config.hasIdeOnboardingBeenShown?.[terminal] === true;
}
function markDialogAsShown(ideType: IdeType | null): void {
  if (hasIdeOnboardingDialogBeenShown(ideType)) {
    return;
  }
  const terminal = getOnboardingTerminalKey(ideType);
  saveGlobalConfig(current => ({
    ...current,
    hasIdeOnboardingBeenShown: {
      ...current.hasIdeOnboardingBeenShown,
      [terminal]: true
    }
  }));
}
function getOnboardingTerminalKey(ideType: IdeType | null): string {
  const terminal = envDynamic.terminal || 'unknown';
  return isVSCodeIde(ideType) ? `openclaude-${terminal}` : terminal;
}
