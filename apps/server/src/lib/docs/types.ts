export type DocsSectionId = 'getting-started' | 'connect-agents' | 'self-hosting-ops';

export interface DocsHeading {
  id: string;
  text: string;
  level: 2 | 3;
}

export interface DocsPageEntry {
  slug: string;
  title: string;
  navLabel: string;
  sectionId: DocsSectionId;
  sectionTitle: string;
  description: string;
  path: string;
  mdPath: string;
  keywords: readonly string[];
  commands?: readonly string[];
  tools?: readonly string[];
  markdown: string;
  headings: readonly DocsHeading[];
}

export interface DocsSidebarSection {
  id: DocsSectionId;
  title: string;
  items: readonly DocsPageEntry[];
}

export interface DocsSearchEntry {
  id: string;
  kind: 'page' | 'section' | 'tool' | 'command';
  title: string;
  subtitle: string;
  to: string;
  hash?: string;
  keywords: string;
}
