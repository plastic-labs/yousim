import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api, readReply } from './api';
import { parseInput } from '../../core/src/commands';
import { terminalConfig, simCommands, metaCommands, commandNames, terminalOnly, keyHints } from './config';
import './index.css';

type SessionMessage = {
  id?: string;
  content: string;
  created_at?: string;
  is_user: boolean;
  kind?: 'auto' | 'error' | 'command' | 'info' | 'help' | 'banner';
};

const App: React.FC = () => {
  const [ready, setReady] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<SessionMessage[]>([]);
  const [command, setCommand] = useState('');
  const [sending, setSending] = useState(false);
  const [name, setName] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const [tempInput, setTempInput] = useState('');
  const [showIntro, setShowIntro] = useState(true);

  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const makeId = () => {
    if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
      return crypto.randomUUID();
    }
    return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  };

  /** Show a failure in the terminal, in place of any reply that never started. */
  const showError = (error: unknown) => {
    console.error(error);
    const content = error instanceof Error ? error.message : String(error);
    setMessages((prev) => [
      ...prev.filter((msg) => msg.content),
      { id: makeId(), content, is_user: false, kind: 'error' },
    ]);
  };

  useEffect(() => {
    const root = document.documentElement;
    const colors = terminalConfig.colors;
    root.style.setProperty('--bg', colors.background);
    root.style.setProperty('--fg', colors.foreground);
    root.style.setProperty('--banner', colors.banner);
    root.style.setProperty('--border', colors.border.color);
    root.style.setProperty('--prompt-default', colors.prompt.default);
    root.style.setProperty('--prompt-host', colors.prompt.host);
    root.style.setProperty('--prompt-user', colors.prompt.user);
    root.style.setProperty('--prompt-input', colors.prompt.input);
    root.style.setProperty('--link', colors.link.text);
    root.style.setProperty('--link-highlight', colors.link.highlightColor);
    root.style.setProperty('--link-highlight-text', colors.link.highlightText);
    root.style.setProperty('--command', colors.commands.textColor);
    root.style.setProperty('--simulator', colors.simulator);
  }, []);

  useEffect(() => {
    // No auth: this UI runs against a local server on your own machine.
    const init = async () => {
      await loadOrCreateSession();
      setReady(true);
    };
    init();
  }, []);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, showIntro]);

  useEffect(() => {
    if (ready && !sending) {
      inputRef.current?.focus();
    }
  }, [ready, sending]);

  const loadOrCreateSession = async () => {
    try {
      const sessions = await api.getSessions('simulator');
      if (sessions.length > 0) {
        // First, so a session that fails to load can still be reset.
        setSessionId(sessions[0].id);
        await openSession(sessions[0]);
      } else {
        const { session_id } = await api.resetSession('simulator');
        setSessionId(session_id);
        setMessages([]);
        setName('');
      }
    } catch (error) {
      showError(error);
    }
  };

  const openSession = async (session: any) => {
    const { messages: msgs } = await api.getSession(session.id);
    const first: string = msgs[0]?.content ?? '';
    setSessionId(session.id);
    setMessages(msgs);
    // Unanswered name prompts leave empty sessions, which still need a name.
    setName(
      msgs.length === 0
        ? ''
        : session.metadata?.name || (first.startsWith('/locate ') ? first.slice(8) : '')
    );
  };

  const show = (kind: SessionMessage['kind'], content: string) =>
    setMessages((prev) => [...prev, { id: makeId(), content, is_user: false, kind }]);

  /** `sessions` lists what is saved; `session <id>` opens one, by any unique prefix. */
  const runSessions = async (prefix?: string) => {
    const sessions = await api.getSessions('simulator');
    if (!prefix) {
      const rows = sessions.map(
        (s) =>
          `${s.id === sessionId ? '*' : ' '} ${s.id.slice(0, 8)}  ` +
          `${s.created_at.slice(0, 16).replace('T', ' ')}  ${s.metadata?.name || '(unnamed)'}`
      );
      show('info', [...rows, '', 'Open one with: session <id>'].join('\n'));
      return;
    }
    const matches = sessions.filter((s) => s.id.startsWith(prefix));
    if (matches.length === 1) await openSession(matches[0]);
    else if (matches.length === 0) show('info', `No simulator session matching "${prefix}".`);
    else show('info', `"${prefix}" matches ${matches.length} sessions. Use more characters.`);
  };

  const runMeta = async (typed: string, cmd: string, args: string[]) => {
    if (cmd === 'clear') {
      setShowIntro(false);
      setMessages([]);
      return;
    }
    if (cmd === 'reset') return handleReset();

    show('command', typed);
    if (cmd === 'help' || cmd === 'banner') show(cmd, cmd);
    else if (cmd === 'sessions' || cmd === 'session') await runSessions(args[0]);
    else if (cmd === 'export') {
      const { messages: saved } = await api.getSession(sessionId!);
      if (!saved.length) return show('info', 'Nothing to export yet: name an identity first.');
      // Same layout as the CLI's export.
      const text = saved.map((m) => `${m.is_user ? '> ' : ''}${m.content}`.trim()).join('\n\n') + '\n';
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
      link.download = `yousim-${name.replace(/[^\w.-]+/g, '-').slice(0, 40)}-${sessionId!.slice(0, 8)}.txt`;
      link.click();
      show('info', `Downloading ${saved.length} messages as ${link.download}`);
    } else show('info', terminalOnly[cmd]);
  };

  const handleReset = async () => {
    if (!sessionId) return;
    try {
      const { session_id } = await api.resetSession('simulator');
      setSessionId(session_id);
      setMessages([]);
      setName('');
      setHistory([]);
      setHistoryIndex(0);
      setTempInput('');
      setShowIntro(true);
    } catch (error) {
      showError(error);
    }
  };

  const handleCommand = async () => {
    if (!sessionId || sending) return;

    const trimmed = command.trim();
    if (!trimmed && !name) return;

    if (trimmed) {
      const nextHistory = [...history, trimmed];
      setHistory(nextHistory);
      setHistoryIndex(nextHistory.length);
    }

    const parsed = parseInput(trimmed, commandNames);
    if (parsed.kind === 'meta') {
      setCommand('');
      // Held until it lands, or a prompt typed meanwhile goes to the old session.
      setSending(true);
      try {
        await runMeta(trimmed, parsed.name, parsed.args);
      } catch (error) {
        showError(error);
      } finally {
        setSending(false);
      }
      return;
    }

    setSending(true);

    const appendMessage = (message: SessionMessage) => {
      setMessages((prev) => [...prev, message]);
    };

    const updateMessage = (id: string, chunk: string) => {
      setMessages((prev) =>
        prev.map((msg) =>
          msg.id === id ? { ...msg, content: msg.content + chunk } : msg
        )
      );
    };

    const manualStream = async (commandText: string, showUserMessage = true) => {
      const assistantId = makeId();
      if (showUserMessage) {
        appendMessage({
          id: makeId(),
          content: commandText,
          is_user: true,
        });
      }
      appendMessage({
        id: assistantId,
        content: '',
        is_user: false,
      });

      const reader = await api.streamManual(sessionId, commandText);
      await readReply(reader, (chunk) => updateMessage(assistantId, chunk));
    };

    try {
      if (!trimmed && name) {
        const autoId = makeId();
        appendMessage({
          id: autoId,
          content: '',
          is_user: true,
          kind: 'auto',
        });

        const reader = await api.streamAuto(sessionId);
        const gaslitCommand = await readReply(reader, (chunk) =>
          updateMessage(autoId, chunk)
        );

        if (gaslitCommand.trim()) {
          await manualStream(gaslitCommand, false);
        }
      } else if (!name) {
        const newName = trimmed;
        await api.updateSessionMetadata(sessionId, { name: newName });
        await manualStream(`/locate ${newName}`);
        // Last, so a failed attempt leaves the name prompt up to try again.
        setName(newName);
      } else {
        await manualStream(trimmed);
      }

      setCommand('');
    } catch (error) {
      showError(error);
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    switch (e.key) {
      case 'Enter':
        e.preventDefault();
        handleCommand();
        break;
      case 'Escape':
        setCommand('');
        break;
      case 'ArrowUp':
        if (historyIndex === history.length) {
          setTempInput(command);
        }
        if (historyIndex > 0) {
          const nextIndex = historyIndex - 1;
          setHistoryIndex(nextIndex);
          setCommand(history[nextIndex]);
        }
        e.preventDefault();
        break;
      case 'ArrowDown':
        if (historyIndex < history.length) {
          const nextIndex = historyIndex + 1;
          setHistoryIndex(nextIndex);
          if (nextIndex === history.length) {
            setCommand(tempInput);
          } else {
            setCommand(history[nextIndex]);
          }
        }
        break;
      case 'Tab':
        e.preventDefault();
        if (!command) return;
        const candidates = [...simCommands.map(([cmd]) => cmd), ...metaCommands.map(([cmd]) => cmd)];
        const match = candidates.find((cmd) => cmd.startsWith(command));
        if (match) {
          setCommand(match);
        }
        break;
      default:
        break;
    }
  };

  const promptNode = useMemo(() => {
    if (sending) {
      return <span className="prompt">LOADING...</span>;
    }
    if (!name) {
      return <span className="prompt">Enter a Name to Simulate &gt;&gt;&gt;</span>;
    }
    return (
      <span className="prompt">
        <span className="prompt-user">{terminalConfig.username}</span>@
        <span className="prompt-host">{terminalConfig.hostname}</span>:$ ~
      </span>
    );
  }, [name, sending]);

  const renderPromptLine = (content: string, key: string) => (
    <p className="terminal-line" key={key}>
      <span className="prompt">
        <span className="prompt-user">{terminalConfig.username}</span>@
        <span className="prompt-host">{terminalConfig.hostname}</span>:$ ~
      </span>{' '}
      <span className="output">{content}</span>
    </p>
  );

  const renderMessageBlocks = () => {
    const firstTurn = messages.find((msg) => msg.is_user);
    return messages.map((msg, index) => {
      if (msg.kind === 'command') return renderPromptLine(msg.content, msg.id!);
      if (msg.kind === 'help') return <React.Fragment key={msg.id}>{renderHelp()}</React.Fragment>;
      if (msg.kind === 'banner') return <React.Fragment key={msg.id}>{renderBanner()}</React.Fragment>;
      if (msg.kind === 'info') {
        return <p className="terminal-line" key={msg.id}>{msg.content}</p>;
      }
      if (msg.kind === 'error') {
        return (
          <p className="terminal-line error" role="alert" key={msg.id}>
            {msg.content}
          </p>
        );
      }
      if (msg.kind === 'auto') {
        return (
          <div className="terminal-block" key={msg.id || `auto-${index}`}>
            <p className="terminal-line searcher">SIMULATOR CLAUDE:</p>
            <p className="terminal-line searcher">{msg.content}</p>
          </div>
        );
      }

      const labelClass = msg.is_user ? 'searcher' : 'simulator';
      const label = 'SIMULATOR CLAUDE:';
      const promptContent =
        msg === firstTurn && msg.content.startsWith('/locate ')
          ? msg.content.slice(8)
          : msg.content;

      return (
        <div className="terminal-block" key={msg.id || `${index}-${msg.content}`}> 
          {msg.is_user && renderPromptLine(promptContent, `prompt-${index}`)}
          <p className={`terminal-line ${labelClass}`}>{label}</p>
          <p className={`terminal-line ${labelClass}`}>{msg.content}</p>
        </div>
      );
    });
  };

  const renderHelp = () => (
    <div className="terminal-block">
      {simCommands.map(([cmd, desc]) => (
        <div className="command-row" key={cmd}>
          <span className="command">{cmd}</span>
          <span>{desc}</span>
        </div>
      ))}
      <div className="terminal-line">&nbsp;</div>
      {metaCommands.map(([cmd, desc]) => (
        <div className="command-row" key={cmd}>
          <span className="command">{cmd}</span>
          <span>{desc}</span>
        </div>
      ))}
      <div className="terminal-line">&nbsp;</div>
      {keyHints.map(([keyLabel, desc]) => (
        <p className="terminal-line" key={keyLabel}>
          Press <span className="keys">{keyLabel}</span> {desc}
        </p>
      ))}
    </div>
  );

  const renderBanner = () => (
    <div className="terminal-block banner">
      {terminalConfig.ascii.map((line, idx) => (
        <pre key={idx}>{line}</pre>
      ))}
      <div className="terminal-line">&nbsp;</div>
      <div className="terminal-line">Welcome to {terminalConfig.title} {terminalConfig.version}</div>
    </div>
  );

  if (!ready) {
    return (
      <main>
        <div id="bars">
          <div id="bar-1">
            <div>YouSim.x64_x86</div>
          </div>
          <div id="bar-2"></div>
          <div id="bar-3"></div>
          <div id="bar-4"></div>
          <div id="bar-5"></div>
        </div>
        <div id="scroll-zone" ref={scrollRef}>
          <div id="terminal">
            <p className="terminal-line">Loading...</p>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main onClick={() => inputRef.current?.focus()}>
      <div id="bars">
        <div id="bar-1">
          <div>YouSim.x64_x86</div>
          <div id="social-buttons">
            <a href="https://x.com/plastic_labs" target="_blank" rel="noreferrer">x</a>
            <a href="https://github.com/plastic-labs" target="_blank" rel="noreferrer">gh</a>
            <a href="https://discord.gg/plasticlabs" target="_blank" rel="noreferrer">dc</a>
          </div>
        </div>
        <div id="bar-2"></div>
        <div id="bar-3"></div>
        <div id="bar-4"></div>
        <div id="bar-5"></div>
      </div>

      <div id="scroll-zone" ref={scrollRef}>
        <div id="terminal">
          {showIntro && renderBanner()}
          {showIntro && renderHelp()}
          {renderMessageBlocks()}
        </div>

        <div id="input-line">
          <div className="input-row">
            {promptNode}
            <input
              ref={inputRef}
              className="terminal-input"
              type="text"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              onKeyDown={handleKeyDown}
              disabled={sending}
              spellCheck={false}
              autoCapitalize="none"
              autoComplete="off"
            />
          </div>
        </div>
      </div>
    </main>
  );
};

export default App;
