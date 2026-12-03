'use strict';

let aiHistory = [];
let aiProject = null;
let aiBusy = false;

function renderAI(panel) {
  if (!currentProject || !editorSession?.draft) {
    panel.replaceChildren();
    panel.append(el('p', 'muted', 'Open a project first.'));
    return;
  }

  if (aiProject !== editorSession) {
    aiHistory = [];
    aiProject = editorSession;
    aiBusy = false;
  }

  const session = editorSession;
  const project = currentProject;
  const file = currentFile;

  panel.replaceChildren();

  const root = el('div', 'ai-assistant');

  const header = el('div', 'ai-header');

  header.append(
    el('div', 'ai-icon', '✦'),
    el('h3', '', 'DevCollab AI'),
    el('span', 'ai-model', 'GPT-5.4 mini')
  );

  const context = el(
    'div',
    'ai-context',
    'Current file: ' + fileLabels[file]
  );

  const actions = el('div', 'ai-actions');

  const output = el('div', 'ai-output');

  const input = document.createElement('textarea');

  input.className = 'ai-input';
  input.placeholder = 'Ask anything about your code...';
  input.maxLength = 2000;
  input.rows = 3;

  const footer = el('div', 'ai-footer');

  const sendButton = el(
    'button',
    'ai-send',
    'Send'
  );

  sendButton.type = 'button';

  function drawMessages() {
    output.replaceChildren();

    if (!aiHistory.length) {
      output.append(el(
        'p',
        'ai-empty',
        'Your AI coding assistant is ready. Select an action or ask a question.'
      ));
    }

    for (const entry of aiHistory) {
      const message = el(
        'div',
        'ai-message ai-' + entry.role
      );

      message.append(
        el('strong', '',
          entry.role === 'user'
            ? 'You'
            : 'DevCollab AI'
        ),
        el('div', 'ai-message-text', entry.text)
      );

      if (entry.role === 'assistant') {
        const copy = el('button', 'ai-copy', 'Copy');
        copy.type = 'button';

        copy.onclick = async () => {
          try {
            await navigator.clipboard.writeText(entry.text);
            copy.textContent = 'Copied!';
          } catch {
            copy.textContent = 'Copy failed';
          }
        };

        message.append(copy);
      }

      output.append(message);
    }

    if (aiBusy) {
      output.append(
        el('div', 'ai-thinking', 'Thinking...')
      );
    }

    output.scrollTop = output.scrollHeight;
  }

  async function askAI(prompt) {
    prompt = prompt.trim();

    if (!prompt || aiBusy) return;

    if (
      editorSession !== session ||
      currentProject !== project
    ) return;

    const selectedFile = currentFile;

    const code = monacoEditor
      ? monacoEditor.getValue()
      : editorSession.draft[selectedFile];

    if (!confirm(
      'Send the current file and your question to OpenAI? ' +
      'API usage may incur charges. Do not send secrets.'
    )) return;

    aiBusy = true;

    aiHistory.push({
      role: 'user',
      text: '[' + fileLabels[selectedFile] + '] ' + prompt
    });

    input.value = '';
    drawMessages();

    root.querySelectorAll('button').forEach(
      button => button.disabled = true
    );

    try {
      const result = await api('/api/ai/assist', {
        method: 'POST',
        body: JSON.stringify({
          projectId: project.id,
          filename: selectedFile,
          code,
          prompt
        })
      });

      if (
        aiProject !== session ||
        editorSession !== session
      ) return;

      aiHistory.push({
        role: 'assistant',
        text: result.answer
      });

    } catch (error) {
      if (aiProject === session) {
        aiHistory.push({
          role: 'assistant',
          text: 'Error: ' + error.message
        });
      }

    } finally {
      if (aiProject === session) {
        aiBusy = false;

        if (
          editorSession === session &&
          document.querySelector('[data-tab="ai"].active')
        ) {
          renderAI(panel);
        }
      }
    }
  }

  const quickActions = [
    ['Explain code', 'Explain this code step by step.'],
    ['Find bugs', 'Find bugs and potential problems in this code.'],
    ['Fix errors', 'Suggest corrected code and explain the fixes.'],
    ['Optimize', 'Suggest ways to optimize this code.'],
    ['Add comments', 'Add useful comments to this code.'],
    ['Generate tests', 'Generate appropriate tests for this code.']
  ];

  for (const [label, prompt] of quickActions) {
    const button = el('button', 'ai-action', label);

    button.type = 'button';
    button.disabled = aiBusy;
    button.onclick = () => askAI(prompt);

    actions.append(button);
  }

  sendButton.disabled = aiBusy;

  sendButton.onclick = () => askAI(input.value);

  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      askAI(input.value);
    }
  });

  const clear = el('button', 'ai-copy', 'Clear chat');

  clear.type = 'button';
  clear.disabled = aiBusy;

  clear.onclick = () => {
    aiHistory = [];
    drawMessages();
  };

  footer.append(input, sendButton);

  root.append(
    header,
    context,
    actions,
    output,
    footer,
    clear,
    el(
      'p',
      'ai-disclaimer',
      'AI may make mistakes. Review generated code before using it.'
    )
  );

  panel.append(root);

  drawMessages();
}
