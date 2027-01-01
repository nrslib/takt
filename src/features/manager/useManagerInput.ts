import { useInput, usePaste, type Key } from 'ink';
import type { useManagerImages } from './useManagerImages.js';
import type { RefObject } from 'react';
import { applyEditorKey, clearEditorInput, commitEditorInput, createEditorState, draftTexts, replaceEditorText, type EditorState } from '../tui/editorState.js';
import type { useConversationSkillCompletion } from '../tui/useConversationSkillCompletion.js';
import { resolveEditorKey } from '../tui/editorKeys.js';
import type { ManagerGoalConfirmationTarget, useManagerAbortConfirmation } from './useManagerAbortConfirmation.js';
import type { SaveManagerAnswer, useManagerQuestionAnswer } from './useManagerQuestionAnswer.js';
import type { useManagerSummaryApproval } from './useManagerSummaryApproval.js';
import type { PendingSummary } from '../../infra/conversations/schema.js';
import type { ManagerSelectedTarget, ManagerSelectionCommand, useManagerSelection } from './useManagerSelection.js';
import { CLEAR_COMMAND, MAKE_GOAL_COMMAND } from './conversationCommands.js';

const PROPOSAL_COMMAND_PREFIXES = [MAKE_GOAL_COMMAND, '/verify', CLEAR_COMMAND];

function isProposalCommandDraft(text: string): boolean {
  const trimmed = text.trim();
  return trimmed !== '' && PROPOSAL_COMMAND_PREFIXES.some((command) => command.startsWith(trimmed));
}

export function useManagerInput({
  exiting, active, isRegistering, savingAnswer, editorRef, edit, submit, onExit, contentWidth, canApprove, abortTurn,
  abortConfirmation, questionAnswer, summaryApproval, isSummaryVisible, selection, selectTarget, confirmGoalOperation, saveAnswer, register, verifyProposal, hasProposalAttachment, clearProposalDiscussion, onInputUnavailable,
  openMenu, slashCompletion, isEpicsOpen, openEpics, handleEpicInput, browseTools, images, currentHandlers, handleDeletionInput,
  isDeletionConfirming,
  showProposal,
  proposalMenuOpen,
}: {
  images: ReturnType<typeof useManagerImages>;
  currentHandlers: RefObject<{ pasteText(text: string): void; handleInput(input: string, key: Key): void } | null>;
  exiting: RefObject<boolean>;
  active: RefObject<boolean>;
  isRegistering: () => boolean;
  savingAnswer: RefObject<{ operationId: string | null } | null>;
  editorRef: RefObject<EditorState>;
  edit: (next: EditorState) => void;
  submit: (text: string) => void;
  abortTurn: () => void;
  onExit: () => void;
  contentWidth: number;
  canApprove: () => boolean;
  abortConfirmation: ReturnType<typeof useManagerAbortConfirmation>;
  questionAnswer: ReturnType<typeof useManagerQuestionAnswer>;
  summaryApproval: ReturnType<typeof useManagerSummaryApproval>;
  isSummaryVisible: () => boolean;
  selection: ReturnType<typeof useManagerSelection>;
  selectTarget: (target: ManagerSelectedTarget) => void;
  confirmGoalOperation: (target: ManagerGoalConfirmationTarget) => Promise<void>;
  saveAnswer: SaveManagerAnswer;
  register: (proposal: PendingSummary, createIssue: boolean) => Promise<void>;
  verifyProposal: (target: PendingSummary) => Promise<void>;
  hasProposalAttachment: boolean;
  clearProposalDiscussion: () => boolean;
  onInputUnavailable: (confirming: ManagerGoalConfirmationTarget['kind']) => void;
  openMenu: (kind: ManagerSelectionCommand) => void;
  showProposal: () => void;
  proposalMenuOpen: boolean;
  isEpicsOpen: () => boolean;
  openEpics: () => void;
  handleEpicInput: (key: Key) => void;
  isDeletionConfirming: () => boolean;
  handleDeletionInput: (key: Key) => boolean;
  slashCompletion: ReturnType<typeof useConversationSkillCompletion>;
  browseTools: (direction: 'toggle' | 'previous' | 'next') => void;
}): void {
  const { abortTarget } = abortConfirmation;
  const { answerTarget, discussion, finishDiscussion } = questionAnswer;
  const pending = hasProposalAttachment ? null : summaryApproval.pending;
  const canShowIssueChoice = (): boolean => (editorRef.current.text === '' || proposalMenuOpen) && isSummaryVisible();
  const isIssueChoiceVisible = (): boolean => canShowIssueChoice() && summaryApproval.isChoosingIssue();
  const editDraft = (next: EditorState): void => {
    const draftChanged = next.text !== editorRef.current.text;
    const shouldCloseProposal = draftChanged && !isRegistering() && pending !== null
      && answerTarget === null && discussion === null && !selection.isOpen() && abortTarget === null
      && !isProposalCommandDraft(next.text);
    if (shouldCloseProposal) summaryApproval.close();
    else if (draftChanged) summaryApproval.reset();
    edit(next);
    slashCompletion.reset();
  };
  const insertText = (text: string, kind: 'insert' | 'paste' = 'insert'): void => {
    if (exiting.current || savingAnswer.current) return;
    if (selection.isOpen() || isEpicsOpen() || isIssueChoiceVisible() || isDeletionConfirming()) return;
    if (abortTarget !== null) { onInputUnavailable(abortTarget.kind); return; }
    if (answerTarget !== null) questionAnswer.switchToFreeText();
    if (answerTarget?.stage === 'report') return;
    editDraft(applyEditorKey(editorRef.current, { kind, text }));
  };
  const pasteText = (text: string): void => {
    if (images.hasPending()) { images.defer(() => currentHandlers.current?.pasteText(text)); return; }
    images.paste.flushPending();
    insertText(text, 'paste');
  };
  usePaste(pasteText);
  const handleInput = (input: string, key: Key): void => {
    if (exiting.current) return;
    if (key.ctrl && input === 'c') {
      const editable = !isEpicsOpen() && !selection.isOpen() && abortTarget === null
        && !isDeletionConfirming()
        && answerTarget?.stage !== 'report' && !savingAnswer.current
        && !isIssueChoiceVisible();
      if (editable && editorRef.current.text !== '') {
        images.clearDraft(draftTexts(editorRef.current));
        // Keep a pending proposal when clearing the draft, and return its selected action to the default.
        summaryApproval.reset();
        edit(clearEditorInput(editorRef.current));
        slashCompletion.reset();
        return;
      }
      exiting.current = true;
      onExit();
      return;
    }
    if (canShowIssueChoice() && summaryApproval.handleIssueInput(pending, key, canApprove(), register)) return;
    if (handleDeletionInput(key)) return;
    if (images.hasPending()) {
      images.defer(() => currentHandlers.current?.handleInput(input, key), key.ctrl || key.meta ? '' : input);
      return;
    }
    const acceptsImages = !savingAnswer.current && answerTarget === null && !selection.isOpen()
      && abortTarget === null && !isEpicsOpen();
    const trailing = acceptsImages ? null : images.paste.discardClearedRest(input, key);
    if (trailing !== null) {
      if (trailing !== '') handleInput(trailing, key);
      return;
    }
    if (savingAnswer.current) return;
    if (acceptsImages) {
      if (images.paste.routeInput(input, key)) return;
      if (key.ctrl && input === 'v') { images.paste.captureClipboard(); return; }
    }
    if (discussion !== null && key.escape) {
      edit(createEditorState(''));
      finishDiscussion(true);
      return;
    }
    if (discussion === null && key.ctrl && input === 't') {
      openEpics();
      return;
    }
    if (discussion === null && answerTarget === null && !selection.isOpen() && !isEpicsOpen()
      && abortTarget === null && key.ctrl && input === 'p') {
      showProposal();
      return;
    }
    if (discussion === null && key.ctrl && (input === 'r' || input === 'g')) {
      openMenu(input === 'r' ? 'answer' : 'goal');
      return;
    }
    if (isEpicsOpen()) {
      handleEpicInput(key);
      return;
    }
    if (selection.isOpen()) {
      selection.handleInput(input, key, selectTarget);
      return;
    }
    if (questionAnswer.handleNavigation(key, editorRef)) {
      return;
    }
    if (abortTarget === null && (key.ctrl && input === 'o' || key.pageUp || key.pageDown)) {
      browseTools(key.ctrl ? 'toggle' : key.pageUp ? 'previous' : 'next');
      return;
    }
    if (key.escape && clearProposalDiscussion()) return;
    if (active.current && key.escape) {
      abortTurn();
      return;
    }
    if (isRegistering() && key.escape) {
      return;
    }
    if (abortTarget !== null) {
      if (input !== '' && !key.ctrl && !key.meta && !key.return && !key.escape) onInputUnavailable(abortTarget.kind);
      abortConfirmation.handleInput(abortTarget, key, confirmGoalOperation);
      return;
    }
    const editKey = resolveEditorKey(input, key, contentWidth);
    if (key.ctrl && editKey === null) return;
    if (answerTarget === null && (!(proposalMenuOpen && pending !== null)
      || (key.tab && slashCompletion.completions.length > 0))
      && (discussion === null || slashCompletion.active) && slashCompletion.handleInput(key, (text) => {
      editDraft(replaceEditorText(editorRef.current, text));
    })) return;
    // Ink は本文と同じチャンクに入った CR/LF を Enter と分類しない。
    const trailingEnter = !key.return && !(key.shift || key.meta)
      && editKey?.kind === 'insert' && /[\r\n]$/u.test(input);
    if (trailingEnter) insertText(input.replace(/(?:\r\n|\r|\n)$/u, ''));
    const submitInput = key.return || trailingEnter;
    if (answerTarget !== null) {
      if (questionAnswer.handleInput(key, submitInput, editorRef, saveAnswer)) return;
    }
    const proposalNavigation = key.upArrow || key.downArrow || (editKey === null && !key.return)
      || (key.return && !key.shift && !key.meta
        && (!isProposalCommandDraft(editorRef.current.text) || summaryApproval.isChoiceNavigated()));
    if (!isRegistering() && canApprove() && answerTarget === null && discussion === null && pending !== null
      && (key.escape || ((editorRef.current.text === '' || proposalMenuOpen) && proposalNavigation))) {
      if (summaryApproval.handleInput(pending, key, verifyProposal)) return;
    }
    if (submitInput) {
      if (key.shift || key.meta) {
        editDraft(applyEditorKey(editorRef.current, { kind: 'newline' }));
      } else if (editorRef.current.text.trim() !== '') {
        const text = editorRef.current.text;
        edit(commitEditorInput(editorRef.current, text));
        slashCompletion.reset();
        submit(text);
      }
      return;
    }
    if (editKey !== null) {
      if (editKey.kind === 'insert') insertText(editKey.text);
      else editDraft(applyEditorKey(editorRef.current, editKey));
    }
  };
  currentHandlers.current = { pasteText, handleInput };
  useInput(handleInput);
}
