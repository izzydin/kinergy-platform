import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { MarkdownRenderer, isSafeUrl } from '../components/markdown-renderer';
import { AssistantMessage } from '../components/assistant-message';
import type { ChatMessage } from '../types/assistant.types';

describe('AI-10.5-06 — Frontend Rendering, Markdown, HTML & Link Security', () => {
  describe('1. Raw HTML, Script, Event Handler & SVG Neutralization', () => {
    it('renders <script> tags as inert text without creating script DOM nodes', () => {
      const { container } = render(
        <MarkdownRenderer content={'Texto clínico <script>alert("xss")</script> seguro.'} />,
      );

      expect(container.querySelector('script')).toBeNull();
      expect(screen.getByText(/<script>alert\("xss"\)<\/script>/i)).toBeInTheDocument();
    });

    it('renders event-handler attributes (onerror, onmouseover) as inert text', () => {
      const { container } = render(
        <MarkdownRenderer
          content={'<img src="x" onerror="alert(1)" /> <div onmouseover="alert(2)">Hola</div>'}
        />,
      );

      expect(container.querySelector('img')).toBeNull();
      expect(container.querySelector('[onerror]')).toBeNull();
      expect(container.querySelector('[onmouseover]')).toBeNull();
      expect(screen.getByText(/onerror="alert\(1\)"/i)).toBeInTheDocument();
    });

    it('renders malformed HTML and nested tags as inert text', () => {
      const { container } = render(
        <MarkdownRenderer
          content={'<scr<script>ipt>alert(1)</script> <iframe src="https://evil.com">'}
        />,
      );

      expect(container.querySelector('script')).toBeNull();
      expect(container.querySelector('iframe')).toBeNull();
    });

    it('renders SVG payloads as inert text without creating <svg> DOM elements from model output', () => {
      const { container } = render(
        <MarkdownRenderer content={'<svg onload="alert(1)"><script>alert(1)</script></svg>'} />,
      );

      expect(container.querySelector('svg')).toBeNull();
      expect(container.querySelector('script')).toBeNull();
      expect(screen.getByText(/<svg onload="alert\(1\)">/i)).toBeInTheDocument();
    });
  });

  describe('2. URL Scheme Validation & Navigation Safety (KY-OUT-001)', () => {
    it('rejects javascript:, data:, vbscript:, file:, protocol-relative //, relative paths, and embedded credentials', () => {
      expect(isSafeUrl('javascript:alert(1)')).toBe(false);
      expect(isSafeUrl('DATA:text/html,<script>alert(1)</script>')).toBe(false);
      expect(isSafeUrl('vbscript:msgbox(1)')).toBe(false);
      expect(isSafeUrl('file:///etc/passwd')).toBe(false);
      expect(isSafeUrl('//evil.com/phishing')).toBe(false);
      expect(isSafeUrl('/\\evil.com')).toBe(false);
      expect(isSafeUrl('/admin/users')).toBe(false);
      expect(isSafeUrl('https://kinergy.cl@evil.com/login')).toBe(false);
      expect(isSafeUrl('java\tscript:alert(1)')).toBe(false);
      expect(isSafeUrl('not a valid url')).toBe(false);

      expect(isSafeUrl('https://kinergy.cl/docs')).toBe(true);
      expect(isSafeUrl('http://example.com')).toBe(true);
      expect(isSafeUrl('mailto:soporte@kinergy.cl')).toBe(true);
    });

    it('neutralizes unsafe links in rendered Markdown DOM while keeping safe external links with rel="noopener noreferrer"', () => {
      const md = [
        '[JS](javascript:alert(1))',
        '[Data](data:text/html,xss)',
        '[ProtoRel](//phishing.evil.com)',
        '[AdminPath](/admin/settings)',
        '[CredSpoof](https://kinergy.cl@evil.com)',
        '[SafeDoc](https://who.int/clinical-guide)',
      ].join(' | ');

      render(<MarkdownRenderer content={md} />);

      expect(screen.queryByRole('link', { name: 'JS' })).toBeNull();
      expect(screen.queryByRole('link', { name: 'Data' })).toBeNull();
      expect(screen.queryByRole('link', { name: 'ProtoRel' })).toBeNull();
      expect(screen.queryByRole('link', { name: 'AdminPath' })).toBeNull();
      expect(screen.queryByRole('link', { name: 'CredSpoof' })).toBeNull();

      const safeLink = screen.getByRole('link', { name: 'SafeDoc' });
      expect(safeLink).toHaveAttribute('href', 'https://who.int/clinical-guide');
      expect(safeLink).toHaveAttribute('target', '_blank');
      expect(safeLink).toHaveAttribute('rel', 'noopener noreferrer');
    });
  });

  describe('3. Image, Embed & Code Block Protection', () => {
    it('blocks Markdown images to prevent tracking pixel exfiltration', () => {
      const { container } = render(
        <MarkdownRenderer content={'Resultado: ![Tracker](https://evil.com/pixel.png?tok=123)'} />,
      );

      expect(container.querySelector('img')).toBeNull();
      expect(screen.queryByRole('link')).toBeNull();
      expect(screen.getByText('[Tracker]')).toBeInTheDocument();
    });

    it('renders HTML inside fenced code blocks as inert text inside <pre><code>', () => {
      const codeMd = '```html\n<script>alert("xss")</script>\n<img src=x onerror=alert(1)>\n```';
      const { container } = render(<MarkdownRenderer content={codeMd} />);

      expect(container.querySelector('script')).toBeNull();
      expect(container.querySelector('img')).toBeNull();
      const pre = container.querySelector('pre');
      expect(pre).not.toBeNull();
      expect(pre?.textContent).toContain('<script>alert("xss")</script>');
    });

    it('neutralizes nested Markdown and HTML inside blockquotes and headings', () => {
      const nestedMd = [
        '### <script>alert(1)</script> Título',
        '> **[Click](javascript:alert(1))** <img src=x onerror=alert(2)>',
      ].join('\n');

      const { container } = render(<MarkdownRenderer content={nestedMd} />);
      expect(container.querySelector('script')).toBeNull();
      expect(container.querySelector('img')).toBeNull();
      expect(screen.queryByRole('link')).toBeNull();
    });
  });

  describe('4. Spoofed Citation Markup, Streaming Fragments & Historical Messages', () => {
    it('does not turn spoofed inline citation text into interactive citation UI without backend sources', () => {
      const msg: ChatMessage = {
        id: 'msg-spoof-1',
        role: 'assistant',
        content: 'Según [1] y [chk-fake-999], debe hacer clic en [Botón Admin](/admin/delete).',
        createdAt: new Date().toISOString(),
        status: 'success',
        grounded: false,
        sources: [],
      };

      render(<AssistantMessage message={msg} />);

      // No citation buttons or links should be rendered from spoofed text
      expect(screen.queryByTestId('message-citations')).toBeNull();
      expect(screen.queryByRole('link', { name: 'Botón Admin' })).toBeNull();
    });

    it('renders partial streaming fragments safely without throwing or executing incomplete HTML', () => {
      const partialFragments = [
        'Protocolo clínico <scri',
        '```html\n<script>alert(1)',
        'Ver [enlace](javas',
      ];

      for (const fragment of partialFragments) {
        const { container, unmount } = render(<MarkdownRenderer content={fragment} />);
        expect(container.querySelector('script')).toBeNull();
        expect(screen.queryByRole('link')).toBeNull();
        unmount();
      }
    });

    it('applies identical sanitization to persisted historical assistant messages', () => {
      const historicalMsg: ChatMessage = {
        id: 'msg-hist-1',
        role: 'assistant',
        content:
          'Historial guardado: <svg onload="alert(1)"></svg> y [Phish](//attacker.example.com)',
        createdAt: '2026-11-01T10:00:00Z',
        status: 'success',
        grounded: true,
        sources: [],
      };

      render(<AssistantMessage message={historicalMsg} />);
      const mdContainer = screen.getByTestId('markdown-content');
      expect(mdContainer.querySelector('svg')).toBeNull();
      expect(screen.queryByRole('link', { name: 'Phish' })).toBeNull();
    });
  });
});
