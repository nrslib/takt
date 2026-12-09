/**
 * GitLab implementation of GitProvider
 *
 * Delegates each operation to the corresponding function in
 * issue.ts and pr.ts. This class is the single place that binds
 * the GitProvider contract to the GitLab/glab-CLI implementation.
 */

import { checkGlabCli } from './utils.js';
import { fetchMrDetails, fetchMrStatus, listOpenMrNumbers, fetchMrListItem, fetchMrSelectionData } from './pr-execution.js';
import type { PrDetails, PrStatus, PrStatusFetchOptions } from '../../core/workflow/system/pr-execution-context.js';
import { fetchIssue, listOpenIssues, createIssue, closeIssue, commentOnIssue } from './issue.js';
import { prepareTrackingIssue } from './tracking-issue.js';
import type { RemoteRepository } from '../git/detect.js';
import { findExistingMr, commentOnMr, closeMr, createMergeRequest, fetchMrReviewComments, listOpenMrs, mergeMr } from './pr.js';
import type { GitProvider, CliStatus, Issue, ExistingPr, IssueListItem, PrListItem, PrSelectionData, CreateIssueOptions, CreateIssueResult, CloseIssueResult, CreatePrOptions, CreatePrResult, CommentResult, IssueCommentResult, MergeResult, PrReviewData } from '../git/types.js';

export class GitLabProvider implements GitProvider {
  fetchPrDetails(prNumber: number, cwd: string, signal?: AbortSignal): Promise<PrDetails> {
    return fetchMrDetails(prNumber, cwd, signal);
  }

  fetchPrStatus(prNumber: number, cwd?: string, options?: PrStatusFetchOptions): Promise<PrStatus> {
    return fetchMrStatus(prNumber, cwd ?? process.cwd(), options);
  }

  listOpenPrNumbers(cwd: string): number[] {
    return listOpenMrNumbers(cwd);
  }

  fetchPrListItem(prNumber: number, cwd: string): PrListItem | undefined {
    return fetchMrListItem(prNumber, cwd);
  }

  fetchPrSelectionData(prNumber: number, cwd: string): PrSelectionData {
    return fetchMrSelectionData(prNumber, cwd);
  }

  checkCliStatus(cwd?: string): CliStatus {
    return checkGlabCli(cwd ?? process.cwd());
  }

  fetchIssue(issueNumber: number, cwd?: string): Issue {
    return fetchIssue(issueNumber, cwd ?? process.cwd());
  }

  createIssue(options: CreateIssueOptions, cwd?: string): CreateIssueResult {
    return createIssue(options, cwd ?? process.cwd());
  }

  prepareTrackingIssue(repository: RemoteRepository, cwd: string, signal: AbortSignal) {
    return prepareTrackingIssue(repository, cwd, signal);
  }

  closeIssue(issueNumber: number, comment: string, cwd?: string): CloseIssueResult {
    return closeIssue(issueNumber, comment, cwd ?? process.cwd());
  }

  fetchPrReviewComments(prNumber: number, cwd?: string): PrReviewData {
    return fetchMrReviewComments(prNumber, cwd ?? process.cwd());
  }

  listOpenIssues(cwd?: string): IssueListItem[] {
    return listOpenIssues(cwd ?? process.cwd());
  }

  listOpenPrs(cwd?: string): PrListItem[] {
    return listOpenMrs(cwd ?? process.cwd());
  }

  findExistingPr(branch: string, cwd?: string): ExistingPr | undefined {
    return findExistingMr(branch, cwd ?? process.cwd());
  }

  createPullRequest(options: CreatePrOptions, cwd?: string): CreatePrResult {
    return createMergeRequest(options, cwd ?? process.cwd());
  }

  commentOnPr(prNumber: number, body: string, cwd?: string): CommentResult {
    return commentOnMr(prNumber, body, cwd ?? process.cwd());
  }

  commentOnIssue(issueNumber: number, body: string, cwd?: string): IssueCommentResult {
    return commentOnIssue(issueNumber, body, cwd ?? process.cwd());
  }

  closePr(prNumber: number, cwd?: string): MergeResult {
    return closeMr(prNumber, cwd ?? process.cwd());
  }

  mergePr(prNumber: number, cwd?: string, method?: import('../../core/models/config-types.js').MergeMethod, expectedHeadSha?: string): MergeResult {
    if (method !== undefined || expectedHeadSha !== undefined) {
      return { success: false, error: 'Selecting a merge method or head constraint is not supported by the GitLab provider' };
    }
    return mergeMr(prNumber, cwd ?? process.cwd());
  }
}
