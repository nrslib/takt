import { createGateway } from './gateway.mjs';

export function createPublisher({ send, readSettings }) {
  const gateway = createGateway({ send, readSettings });

  return {
    async publish({ project, work }) {
      const draft = await gateway.findDraft({ work });
      const preview = await gateway.request('preview', { project, draft });
      await gateway.request('record', { project, preview });
      return gateway.request('release', { project, draft, preview });
    },
    preview(project, draft) {
      return gateway.request('preview', { project, draft });
    },
    discover(project, query) {
      return gateway.findDraft({ project, work: query });
    },
    record(project, draft) {
      return gateway.request('record', { project, draft });
    },
  };
}
