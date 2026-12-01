import { Box, Text } from 'ink';
import type { ReactElement } from 'react';
import { toDisplayText } from '../tui/displayText.js';
import { questionChoices, type AnswerTarget } from './useManagerQuestionAnswer.js';
import { getLabel } from '../../shared/i18n/index.js';
import { formatGoalName } from './goalDisplay.js';
import { questionProject } from './inquiryAnswer.js';

export function ManagerAnswerDialog({ answerTarget, bodyText, bodyRange, lang }: {
  answerTarget: AnswerTarget;
  bodyText: string;
  bodyRange?: { start: number; end: number; total: number };
  lang: 'en' | 'ja';
}): ReactElement {
  const { pending, stage, choice } = answerTarget;
  const { question } = pending;
  const choices = stage === 'report' || choice !== null ? questionChoices(answerTarget, lang) : [];
  return (
    <Box borderStyle="round" flexDirection="column" paddingX={1}>
      <Text bold wrap="truncate-end">{getLabel(`manager.inquiryKinds.${question.kind ?? 'question'}`, lang)} · {toDisplayText(questionProject(pending))}</Text>
      <Text dimColor>{getLabel('manager.slack.inquiryId', lang, { id: question.id })}</Text>
      {pending.goalId !== null && <Text dimColor>{formatGoalName(pending.objective)}</Text>}
      <Box marginTop={1} flexDirection="column">
        <Text bold>{getLabel(stage === 'report' || stage === 'comment' ? 'manager.answerOperation' : 'manager.answerQuestion', lang)}</Text>
        <Text>{bodyText}</Text>
        {bodyRange !== undefined && <Text dimColor>{getLabel('manager.answerScroll', lang, {
          start: String(bodyRange.start), end: String(bodyRange.end), total: String(bodyRange.total),
        })}</Text>}
      </Box>
      {question.recommendation !== undefined && (
        <Box marginTop={1} flexDirection="column">
          <Text bold>{getLabel('manager.answerRecommendation', lang)}</Text>
          <Text>{toDisplayText(question.recommendation)}</Text>
        </Box>
      )}
      <Box marginTop={1} flexDirection="column">
        <Text bold>{getLabel(stage === 'comment' ? 'manager.answerStages.comment'
          : stage === 'report' ? 'manager.answerStages.report'
          : choices.length > 0 ? 'manager.answerOptions' : 'manager.answerPrompt', lang)}</Text>
        {choices.map((label, index) => (
          <Text key={index} inverse={choice === index}>{choice === index ? '› ' : '  '}{toDisplayText(label)}</Text>
        ))}
        {stage === 'question' && choice === null && <Text>{getLabel('manager.answerDiscussShortcut', lang)}</Text>}
        <Text dimColor>{getLabel(choices.length > 0 ? 'manager.answerChoiceHint' : 'manager.answerTextHint', lang)}</Text>
      </Box>
    </Box>
  );
}
