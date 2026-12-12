import fs from 'fs/promises';
import path from 'path';
import { isExcelFile } from './utils/files/index.js';
import { exceljsPackage } from './utils/files/excel.js';
import { pizzipPackage } from './utils/files/docx.js';
import { filePatternAlternatives, pathBelow, ripgrepGlobMatcher, MAX_OUTPUT_LINE_CHARS } from './local-search-manager.js';
import type { SearchSessionOptions, SourceSink } from './local-search-manager.js';

/** The extensions of the files the Excel and DOCX searches are for (see targetsOfficeFiles) */
const EXCEL_EXTENSIONS = ['.xlsx', '.xls', '.xlsm', '.xlsb'];
const DOCX_EXTENSIONS = ['.docx'];

export class OfficeSearch {
  start(options: SearchSessionOptions, validPath: string, startSource: (
    source: 'excel' | 'docx', search: (sink: SourceSink) => Promise<void>,
  ) => void): void {
    // For content searches, only search Excel files when contextually relevant:
    // - filePattern explicitly targets Excel files (*.xlsx, *.xls, etc.)
    // - or rootPath is an Excel file itself
    const shouldSearchExcel = options.searchType === 'content' &&
      this.targetsOfficeFiles(EXCEL_EXTENSIONS, options.filePattern, validPath);

    if (shouldSearchExcel) {
      startSource('excel', sink => this.searchExcelFiles(
        validPath,
        options.pattern,
        options.ignoreCase !== false,
        sink,
        options.filePattern,  // Pass filePattern to filter Excel files too
        options.includeHidden === true
      ));
    }

    // For content searches, also search DOCX files
    const shouldSearchDocx = options.searchType === 'content' &&
      this.targetsOfficeFiles(DOCX_EXTENSIONS, options.filePattern, validPath);

    if (shouldSearchDocx) {
      startSource('docx', sink => this.searchDocxFiles(
        validPath,
        options.pattern,
        options.ignoreCase !== false,
        sink,
        options.filePattern,
        options.includeHidden === true
      ));
    }
  }

  /**
   * Search Excel files for content matches
   * Called during content search to include Excel files alongside text files
   * Searches ALL sheets in each Excel file (row-wise for cross-column matching)
   *
   * TODO: Refactor - Extract Excel search logic to separate module (src/utils/search/excel-search.ts)
   * and inject into SearchManager, similar to how file handlers are structured in src/utils/files/
   * This would allow adding other file type searches (PDF, etc.) without bloating search-manager.ts
   */
  private async searchExcelFiles(
    rootPath: string,
    pattern: string,
    ignoreCase: boolean,
    sink: SourceSink,
    filePattern?: string,
    includeHidden = false
  ): Promise<void> {
    // Office file search always uses literal matching to prevent ReDoS.
    // Regex patterns are treated as literal strings — this is intentional.
    const searchTerm = ignoreCase ? pattern.toLowerCase() : pattern;

    // Find Excel files recursively
    let excelFiles = await this.findExcelFiles(rootPath, sink, includeHidden);

    // Filter by filePattern if provided
    if (filePattern) {
      excelFiles = this.filterOfficeFiles(excelFiles, filePattern, rootPath);
    }

    if (excelFiles.length === 0) return;
    // ExcelJS, to search all sheets: loaded here if the server hasn't yet
    // (a search runs in the background, so it isn't refused while it loads)
    const ExcelJS = exceljsPackage.load();

    for (const filePath of excelFiles) {
      if (sink.isStopped()) break;

      try {
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(filePath);

        // Search ALL sheets in the workbook (row-wise for speed and cross-column matching)
        for (const worksheet of workbook.worksheets) {
          if (sink.isStopped()) break;

          const sheetName = worksheet.name;

          // Iterate through rows (faster than cell-by-cell)
          worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
            if (sink.isStopped()) return;

            // Build a concatenated string of all cell values in the row
            const rowValues: string[] = [];
            row.eachCell({ includeEmpty: false }, (cell) => {
              if (cell.value === null || cell.value === undefined) return;

              let cellStr: string;
              if (typeof cell.value === 'object') {
                if ('result' in cell.value) {
                  cellStr = String(cell.value.result ?? '');
                } else if ('richText' in cell.value) {
                  cellStr = (cell.value as any).richText.map((rt: any) => rt.text).join('');
                } else if ('text' in cell.value) {
                  cellStr = String((cell.value as any).text);
                } else {
                  cellStr = String(cell.value);
                }
              } else {
                cellStr = String(cell.value);
              }

              if (cellStr.trim()) {
                rowValues.push(cellStr);
              }
            });

            // Join all cell values with space for cross-column matching
            const rowText = rowValues.join(' ');

            const textToSearch = ignoreCase ? rowText.toLowerCase() : rowText;
            const matchIndex = textToSearch.indexOf(searchTerm);
            if (matchIndex !== -1) {
              const matchContext = this.getMatchContext(rowText, matchIndex, searchTerm.length);

              sink.onMatch({
                file: `${filePath}:${sheetName}!Row${rowNumber}`,
                line: rowNumber,
                match: matchContext,
                type: 'content'
              });
            }
          });
        }
      } catch (error) {
        // Skip files that can't be read (permission issues, corrupted, etc.); the answer says so
        sink.couldNotRead('file', filePath, error);
        continue;
      }
    }
  }

  /**
   * Whether the Excel/DOCX search walks into a folder: never node_modules, and a
   * hidden one (a name starting with '.') only with includeHidden, as ripgrep
   * enters hidden folders only with --hidden.
   */
  private officeWalkEnters(name: string, includeHidden: boolean): boolean {
    return name !== 'node_modules' && (includeHidden || !name.startsWith('.'));
  }

  /**
   * Find all Excel files in a directory recursively. Stops walking once the
   * search is stopped; a folder it can't list is reported to the sink.
   */
  private async findExcelFiles(rootPath: string, sink: SourceSink, includeHidden = false): Promise<string[]> {
    const excelFiles: string[] = [];
    const enters = (name: string) => this.officeWalkEnters(name, includeHidden);

    async function walk(dir: string): Promise<void> {
      if (sink.isStopped()) return;
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });

        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);

          if (entry.isDirectory()) {
            if (enters(entry.name)) {
              await walk(fullPath);
            }
          } else if (entry.isFile() && isExcelFile(entry.name)) {
            excelFiles.push(fullPath);
          }
        }
      } catch (error) {
        // Skip directories we can't read; the answer says so
        sink.couldNotRead('folder', dir, error);
      }
    }

    // Check if rootPath is a file or directory
    try {
      const stats = await fs.stat(rootPath);
      if (stats.isFile() && isExcelFile(rootPath)) {
        return [rootPath];
      } else if (stats.isDirectory()) {
        await walk(rootPath);
      }
    } catch {
      // Path doesn't exist or can't be accessed
    }

    return excelFiles;
  }

  /**
   * The Excel/DOCX files a filePattern selects, as ripgrep's globs select text
   * files (ripgrepGlobMatcher), ignoring case: one of its alternatives matches
   * the file (any file, when all of them are "!" alternatives), and none of its
   * "!" alternatives leaves it out (see officeFileExcluded). A search path that
   * is itself a file is searched whatever the pattern says, as ripgrep searches
   * a file it is given.
   */
  private filterOfficeFiles(files: string[], filePattern: string, rootPath: string): string[] {
    const patterns = filePatternAlternatives(filePattern);
    const includes = patterns.filter(pat => !pat.startsWith('!')).map(pat => ripgrepGlobMatcher(pat, true));
    const excludes = patterns.filter(pat => pat.startsWith('!')).map(pat => pat.slice(1));
    return files.filter(filePath => {
      if (filePath === rootPath) return true;
      const relativePath = pathBelow(rootPath, filePath);
      return (includes.length === 0 || includes.some(matches => matches(relativePath))) &&
        !excludes.some(pat => this.officeFileExcluded(relativePath, pat));
    });
  }

  /**
   * Whether a "!" alternative of a filePattern (given without its "!") leaves an
   * Excel/DOCX file out - as it leaves text files out of ripgrep's search: when
   * it matches the file, or a directory between the search path and the file;
   * ending in '/', only directories.
   */
  private officeFileExcluded(relativePath: string, exclusion: string): boolean {
    const dirOnly = exclusion.endsWith('/');
    const matches = ripgrepGlobMatcher(exclusion.replace(/\/+$/, ''), true);
    const parts = relativePath.split('/');
    // The directories between the search path and the file, then the file itself
    const candidates = parts.map((_, i) => parts.slice(0, i + 1).join('/')).slice(0, dirOnly ? -1 : undefined);
    return candidates.some(candidate => matches(candidate));
  }

  /**
   * Whether a content search runs the Excel or DOCX search, the one for files
   * with these extensions. Only when contextually relevant: the rootPath is
   * such a file, or a filePattern alternative targets them ("*.xlsx",
   * "budget.xlsx") - which one that leaves files out ("!*.xlsx") does not.
   * Each alternative is checked on its own, so "report.xlsx|memo.docx" runs both.
   */
  private targetsOfficeFiles(extensions: string[], filePattern: string | undefined, rootPath: string): boolean {
    const lowerRootPath = rootPath.toLowerCase();
    const targetingPatterns = filePatternAlternatives(filePattern)
      .filter(pattern => !pattern.startsWith('!'))
      .map(pattern => pattern.toLowerCase());
    return extensions.some(ext => lowerRootPath.endsWith(ext) ||
      targetingPatterns.some(pattern => pattern.includes(`*${ext}`) || pattern.endsWith(ext)));
  }

  /**
   * Search DOCX files for content matches
   * Extracts <w:t> text from document.xml and searches it
   */
  private async searchDocxFiles(
    rootPath: string,
    pattern: string,
    ignoreCase: boolean,
    sink: SourceSink,
    filePattern?: string,
    includeHidden = false
  ): Promise<void> {
    // Office file search always uses literal matching to prevent ReDoS.
    // Regex patterns are treated as literal strings — this is intentional.
    const searchTerm = ignoreCase ? pattern.toLowerCase() : pattern;

    let docxFiles = await this.findDocxFiles(rootPath, sink, includeHidden);

    if (filePattern) {
      docxFiles = this.filterOfficeFiles(docxFiles, filePattern, rootPath);
    }

    if (docxFiles.length === 0) return;
    // PizZip, to open the DOCX files: loaded here if the server hasn't yet
    const PizZip = pizzipPackage.load();

    for (const filePath of docxFiles) {
      if (sink.isStopped()) break;

      try {
        const buf = await fs.readFile(filePath);
        const zip = new PizZip(buf);

        // Search all XML parts that can contain text
        const xmlParts = ['word/document.xml', 'word/header1.xml', 'word/header2.xml',
          'word/header3.xml', 'word/footer1.xml', 'word/footer2.xml', 'word/footer3.xml'];

        for (const xmlPath of xmlParts) {
          if (sink.isStopped()) break;

          const file = zip.file(xmlPath);
          if (!file) continue;

          const xml = file.asText();
          // Extract all <w:t> text with position tracking
          const wtRe = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g;
          let m;
          let lineNum = 0;

          while ((m = wtRe.exec(xml)) !== null) {
            if (sink.isStopped()) break;
            const text = m[1];
            if (!text || !text.trim()) continue;
            lineNum++;

            const textToSearch = ignoreCase ? text.toLowerCase() : text;
            const matchIndex = textToSearch.indexOf(searchTerm);
            if (matchIndex !== -1) {
              const matchContext = this.getMatchContext(text, matchIndex, searchTerm.length);

              const partName = xmlPath === 'word/document.xml' ? '' : `:${xmlPath.replace('word/', '')}`;
              sink.onMatch({
                file: `${filePath}${partName}`,
                line: lineNum,
                match: matchContext,
                type: 'content'
              });
            }
          }
        }
      } catch (error) {
        // A file that can't be read: the answer says so
        sink.couldNotRead('file', filePath, error);
        continue;
      }
    }
  }

  /**
   * Find all DOCX files in a directory recursively. Stops walking once the
   * search is stopped; a folder it can't list is reported to the sink.
   */
  private async findDocxFiles(rootPath: string, sink: SourceSink, includeHidden = false): Promise<string[]> {
    const docxFiles: string[] = [];
    const enters = (name: string) => this.officeWalkEnters(name, includeHidden);
    const isDocx = (name: string) => name.toLowerCase().endsWith('.docx');

    async function walk(dir: string): Promise<void> {
      if (sink.isStopped()) return;
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (enters(entry.name)) {
              await walk(fullPath);
            }
          } else if (entry.isFile() && isDocx(entry.name)) {
            docxFiles.push(fullPath);
          }
        }
      } catch (error) {
        sink.couldNotRead('folder', dir, error);
      }
    }

    try {
      const stats = await fs.stat(rootPath);
      if (stats.isFile() && isDocx(rootPath)) {
        return [rootPath];
      } else if (stats.isDirectory()) {
        await walk(rootPath);
      }
    } catch { /* skip */ }

    return docxFiles;
  }

  /**
   * Extract context around a match for display (show surrounding text)
   */
  private getMatchContext(text: string, matchStart: number, matchLength: number): string {
    const contextChars = 50; // chars before and after match
    const start = Math.max(0, matchStart - contextChars);
    const end = Math.min(text.length, matchStart + matchLength + contextChars);

    let context = text.substring(start, end);

    // Add ellipsis if truncated
    if (start > 0) context = '...' + context;
    if (end < text.length) context = context + '...';

    return context;
  }
}
