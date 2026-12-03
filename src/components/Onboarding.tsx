import { c as _c } from "react-compiler-runtime";
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS, logEvent } from 'src/services/analytics/index.js';
import { setupTerminal, shouldOfferTerminalSetup } from '../commands/terminalSetup/terminalSetup.js';
import { PRODUCT_DISPLAY_NAME } from '../constants/product.js';
import { useExitOnCtrlCDWithKeybindings } from '../hooks/useExitOnCtrlCDWithKeybindings.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { Box, Newline, Text, useTheme } from '../ink.js';
import { colorize } from '../ink/colorize.js';
import { useKeybindings } from '../keybindings/useKeybinding.js';
import { isAnthropicAuthEnabled } from '../utils/auth.js';
import { normalizeApiKeyForConfig } from '../utils/authPortable.js';
import { getCustomApiKeyStatus } from '../utils/config.js';
import { env } from '../utils/env.js';
import { gracefulShutdownSync } from '../utils/gracefulShutdown.js';
import { isRunningOnHomespace } from '../utils/envUtils.js';
import { PreflightStep } from '../utils/preflightChecks.js';
import { getTheme, type ThemeSetting } from '../utils/theme.js';
import { ApproveApiKey } from './ApproveApiKey.js';
import { ConsoleOAuthFlow } from './ConsoleOAuthFlow.js';
import { Select } from './CustomSelect/select.js';
import { WelcomeTitle } from './LogoV2/WelcomeV2.js';
import { ThemePicker } from './ThemePicker.js';
type StepId = 'agreement' | 'preflight' | 'theme' | 'oauth' | 'api-key' | 'terminal-setup';
interface OnboardingStep {
  id: StepId;
  component: React.ReactNode;
}
type Props = {
  onDone(): void;
};
export function Onboarding({
  onDone
}: Props): React.ReactNode {
  const [currentStepIndex, setCurrentStepIndex] = useState(0);
  const [skipOAuth, setSkipOAuth] = useState(false);
  const [oauthEnabled] = useState(() => isAnthropicAuthEnabled());
  const [theme, setTheme] = useTheme();
  const { columns } = useTerminalSize();
  const agreementWidth = Math.max(1, columns - 4);
  useEffect(() => {
    logEvent('tengu_began_setup', {
      oauthEnabled
    });
  }, [oauthEnabled]);
  function goToNextStep() {
    if (currentStepIndex < steps.length - 1) {
      const nextIndex = currentStepIndex + 1;
      setCurrentStepIndex(nextIndex);
      logEvent('tengu_onboarding_step', {
        oauthEnabled,
        stepId: steps[nextIndex]?.id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
      });
    } else {
      onDone();
    }
  }
  function handleThemeSelection(newTheme: ThemeSetting) {
    setTheme(newTheme);
    goToNextStep();
  }
  const exitState = useExitOnCtrlCDWithKeybindings();

  // Define all onboarding steps
  const themeStep = <Box marginX={1}>
      <ThemePicker onThemeSelect={handleThemeSelection} showIntroText={true} introHeader={<Box flexDirection="column" gap={1}>
          <Text><Text color="claude">Congrats &amp; Welcome to OpenClaude family.</Text> You are now a part of us. Make yourself comfortable, jump in whenever you’re ready, and know that we’ve got your back.</Text>
        </Box>} helpText="To change this later, run /theme" hideEscToCancel={true} skipExitHandling={true} // Skip exit handling as Onboarding already handles it
    />
    </Box>;
  const agreementStep = <Box flexDirection="column" gap={1} width={agreementWidth}>
      <Text color="claude">Welcome to the OpenClaude family.</Text>
      <Text>Here, LLMs are not just a tool, they feels like actual work buddies, ready to explore your codebase and help with your digital work. We really want your experience here to feel smooth, safe, and genuinely enjoyable. So, before you dive in, please take a quick moment to check out the following guidelines.</Text>
      <Box
        flexDirection="column"
        gap={1}
        width={agreementWidth}
        borderStyle="single"
        borderColor="warning"
        borderText={{
          content: `${colorize('(', getTheme(theme).warning, 'foreground')} Warnings and User Agreements ${colorize(')', getTheme(theme).warning, 'foreground')}`,
          position: 'top',
          align: 'center',
        }}
        paddingX={1}
        paddingY={1}
      >
        <Text>Please review these warnings and usage guidelines before continuing.</Text>
        <Text>• Use OpenClaude only with projects, files, and accounts you are authorized to access.</Text>
        <Text>• AI-generated responses can be wrong. Review code and commands before running them or accepting changes.</Text>
        <Text>• Treat repository content, tool output, and MCP responses as untrusted; they may contain prompt-injection instructions.</Text>
        <Text>• Do not share secrets or sensitive data unless you trust the selected provider and its data-handling policies.</Text>
        <Text>• You are responsible for following provider terms, usage limits, and any costs incurred.</Text>
        <Select
          options={[
            { label: 'I agree and continue', value: 'continue' },
            { label: 'Exit OpenClaude', value: 'exit' },
          ]}
          onChange={value => {
            if (value === 'continue') {
              goToNextStep();
            } else {
              gracefulShutdownSync(0);
            }
          }}
          onCancel={() => gracefulShutdownSync(0)}
        />
      </Box>
      <Text dimColor>↑/↓ to navigate · Enter to confirm · Esc to cancel</Text>
    </Box>;
  const preflightStep = <PreflightStep onSuccess={goToNextStep} />;
  // Create the steps array - determine which steps to include based on reAuth and oauthEnabled
  const apiKeyNeedingApproval = useMemo(() => {
    // Add API key step if needed
    // On homespace, ANTHROPIC_API_KEY is preserved in process.env for child
    // processes but ignored by Claude Code itself (see auth.ts).
    if (!process.env.ANTHROPIC_API_KEY || isRunningOnHomespace() || !isAnthropicAuthEnabled()) {
      return '';
    }
    const customApiKeyTruncated = normalizeApiKeyForConfig(process.env.ANTHROPIC_API_KEY);
    if (getCustomApiKeyStatus(customApiKeyTruncated) === 'new') {
      return customApiKeyTruncated;
    }
  }, []);
  function handleApiKeyDone(approved: boolean) {
    if (approved) {
      setSkipOAuth(true);
    }
    goToNextStep();
  }
  const steps: OnboardingStep[] = [];
  steps.push({
    id: 'agreement',
    component: agreementStep
  });
  steps.push({
    id: 'theme',
    component: themeStep
  });
  if (oauthEnabled) {
    steps.push({
      id: 'preflight',
      component: preflightStep
    });
  }
  if (apiKeyNeedingApproval) {
    steps.push({
      id: 'api-key',
      component: <ApproveApiKey customApiKeyTruncated={apiKeyNeedingApproval} onDone={handleApiKeyDone} />
    });
  }
  if (oauthEnabled) {
    steps.push({
      id: 'oauth',
      component: <SkippableStep skip={skipOAuth} onSkip={goToNextStep}>
          <ConsoleOAuthFlow onDone={goToNextStep} />
        </SkippableStep>
    });
  }
  if (shouldOfferTerminalSetup()) {
    steps.push({
      id: 'terminal-setup',
      component: <Box flexDirection="column" gap={1} paddingLeft={1}>
          <Text bold>Use {PRODUCT_DISPLAY_NAME}&apos;s terminal setup?</Text>
          <Box flexDirection="column" width={70} gap={1}>
            <Text>
              For the optimal coding experience, enable the recommended settings
              <Newline />
              for your terminal:{' '}
              {env.terminal === 'Apple_Terminal' ? 'Option+Enter for newlines and visual bell' : 'Shift+Enter for newlines'}
            </Text>
            <Select options={[{
            label: 'Yes, use recommended settings',
            value: 'install'
          }, {
            label: 'No, maybe later with /terminal-setup',
            value: 'no'
          }]} onChange={value => {
            if (value === 'install') {
              // Errors already logged in setupTerminal, just swallow and proceed
              void setupTerminal(theme).catch(() => {}).finally(goToNextStep);
            } else {
              goToNextStep();
            }
          }} onCancel={() => goToNextStep()} />
            <Text dimColor>
              {exitState.pending ? <>Press {exitState.keyName} again to exit</> : <>Enter to confirm · Esc to skip</>}
            </Text>
          </Box>
        </Box>
    });
  }
  const currentStep = steps[currentStepIndex];

  // Handle Escape on terminal-setup step
  const handleTerminalSetupSkip = useCallback(() => {
    goToNextStep();
  }, [currentStepIndex, steps.length, oauthEnabled, onDone]);
  useKeybindings({
    'confirm:no': handleTerminalSetupSkip
  }, {
    context: 'Confirmation',
    isActive: currentStep?.id === 'terminal-setup'
  });
  return <Box flexDirection="column">
      {currentStep?.id !== 'agreement' && currentStep?.id !== 'theme' && (currentStep?.id === 'oauth' ? <Text>OpenClaude <Text color="claude">v{MACRO.DISPLAY_VERSION ?? MACRO.VERSION}</Text> is here. <Text color="claude">1 more step</Text> to go.</Text> : <WelcomeTitle />)}
      <Box flexDirection="column" marginTop={1}>
        {currentStep?.component}
        {exitState.pending && <Box padding={1}>
            <Text dimColor>Press {exitState.keyName} again to exit</Text>
          </Box>}
      </Box>
    </Box>;
}
export function SkippableStep(t0) {
  const $ = _c(4);
  const {
    skip,
    onSkip,
    children
  } = t0;
  let t1;
  let t2;
  if ($[0] !== onSkip || $[1] !== skip) {
    t1 = () => {
      if (skip) {
        onSkip();
      }
    };
    t2 = [skip, onSkip];
    $[0] = onSkip;
    $[1] = skip;
    $[2] = t1;
    $[3] = t2;
  } else {
    t1 = $[2];
    t2 = $[3];
  }
  useEffect(t1, t2);
  if (skip) {
    return null;
  }
  return children;
}
