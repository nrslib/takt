import { useEffect, useRef, useState } from 'react';
import { MarkdownView } from './markdown-view.js';

export function EditorChatTranscript({ messages, pending, open }: {
  messages: readonly { role: 'user' | 'assistant'; text: string }[];
  pending?: string;
  open: boolean;
}) {
  const transcript = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open && transcript.current !== null) transcript.current.scrollTop = transcript.current.scrollHeight;
  }, [messages, open, pending]);
  return <div className="editor-chat-messages" ref={transcript} role="log" tabIndex={0}>
    {messages.map((message, index) => <div key={index} className="editor-chat-message" data-role={message.role}>
      {message.role === 'assistant' ? <MarkdownView text={message.text} /> : <p>{message.text}</p>}
    </div>)}
    {pending !== undefined && <div className="editor-chat-message" data-role="user"><p>{pending}</p></div>}
  </div>;
}

export function EditorChatActivity({ startedAt, labels }: {
  startedAt: number;
  labels?: { waiting: string; elapsed: (seconds: number) => string };
}) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds(Math.floor((performance.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  return <span className="response-indicator small">
    <span className="response-indicator-dots" aria-hidden="true"><span /><span /><span /></span>
    <span role="status">{labels?.waiting ?? 'AIの応答を待っています'}</span>
    <span className="workflow-chat-elapsed" aria-hidden="true">{labels?.elapsed(seconds) ?? `${seconds}秒`}</span>
  </span>;
}
