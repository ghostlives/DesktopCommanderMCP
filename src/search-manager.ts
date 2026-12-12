import { LocalSearchManager, type SearchSessionOptions, type SourceSink } from './local-search-manager.js';
import { OfficeSearch } from './office-search.js';
import { validatePath } from './tools/filesystem.js';
import { getRipgrepPath } from './utils/ripgrep-resolver.js';
import { capture } from './utils/capture.js';

export * from './local-search-manager.js';

export class SearchManager extends LocalSearchManager {
  private readonly officeSearch = new OfficeSearch();

  constructor() {
    super(validatePath, getRipgrepPath, capture);
  }

  protected override startAdditionalSources(
    options: SearchSessionOptions,
    validPath: string,
    startSource: (source: 'excel' | 'docx', search: (sink: SourceSink) => Promise<void>) => void,
  ): void {
    this.officeSearch.start(options, validPath, startSource);
  }
}

export const searchManager = new SearchManager();
