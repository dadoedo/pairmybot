// Small helpers for the HTML that the site writes itself.

export const esc = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** The address as people read it, without the scheme. */
export const hostOf = (baseUrl: string): string => baseUrl.replace(/^https?:\/\//, "");

const BACK_ICON = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3 5 8l5 5"/></svg>';

export const backLink = (href = "/", label = "Back to PairMyBot"): string => `<a class="back" href="${href}">${BACK_ICON}${label}</a>`;

export const external = (href: string, text: string): string => `<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`;

/** A file or folder in the project's repository. */
export const repo = (path: string, text: string): string => external(`https://github.com/dadoedo/pairmybot/blob/main/${path}`, text);

/**
 * Plain Markdown from the site's own page bodies, for /llms-full.txt. It handles only the tags those bodies use,
 * so it is not a general HTML converter.
 */
export function htmlToText(html: string, baseUrl: string): string {
  const blocks: string[] = [];
  return html
    .replace(/<a class="back"[\s\S]*?<\/a>/g, "")
    .replace(/<(svg|script|style)\b[\s\S]*?<\/\1>/g, "")
    .replace(/<pre><code>([\s\S]*?)<\/code><\/pre>/g, (_, code: string) => `\n\u0000${blocks.push(code) - 1}\u0000\n`)
    .replace(/\n\s*/g, "\n")
    .replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g, (_, href: string, text: string) => `${text} (${href.startsWith("/") ? baseUrl : ""}${href})`)
    .replace(/<h1[^>]*>/g, "\n## ")
    .replace(/<h2[^>]*>/g, "\n### ")
    .replace(/<h3[^>]*>/g, "\n#### ")
    // Numbered lists keep their numbers, so the order of steps survives. The site's lists are not nested.
    .replace(/<ol[^>]*>([\s\S]*?)<\/ol>/g, (_, items: string) => {
      let n = 0;
      return `${items.replace(/<li[^>]*>\s*/g, () => `\n${++n}. `)}\n`;
    })
    .replace(/<li[^>]*>\s*/g, "\n- ")
    .replace(/<\/?code[^>]*>/g, "`")
    .replace(/<\/(h1|h2|h3|p|ul|div)>/g, "\n")
    .replace(/<br>/g, ": ")
    .replace(/<[^>]+>/g, "")
    .replace(/\u0000(\d+)\u0000/g, (_, i: string) => `\`\`\`\n${blocks[Number(i)]}\n\`\`\``)
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&amp;", "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
