import { AcDbDatabase, AcDbFileType, log } from '@mlightcad/data-model'

/**
 * Describes an unresolved external reference found in a DWG file.
 */
export interface AcXRefInfo {
  /** The block name in the host drawing */
  blockName: string
  /** The file path stored in the DWG (may be relative or absolute) */
  xrefPathName: string
  /** Whether this is an overlay (true) or attachment (false) */
  isOverlay: boolean
  /** The handle of the block record */
  blockRecordHandle: string
}

/**
 * Callback type for resolving xref file data.
 *
 * The host application provides this callback to supply the binary content
 * of referenced DWG files. This decouples the resolver from any specific
 * file access mechanism (upload, fetch, virtual FS, etc.).
 *
 * @param xrefPath - The file path as stored in the DWG file
 * @param hostFilePath - The path/URI of the host (parent) DWG file, for relative path resolution
 * @returns The file content as ArrayBuffer, or null if the file cannot be found
 */
export type AcXRefFileProvider = (
  xrefPath: string,
  hostFilePath?: string
) => Promise<ArrayBuffer | null>

/**
 * Options for configuring xref resolution behavior.
 */
export interface AcXRefResolverOptions {
  /**
   * Callback that provides xref file data.
   * If not set, xrefs will be detected but not resolved.
   */
  fileProvider?: AcXRefFileProvider

  /**
   * Maximum depth for nested xref resolution.
   * Prevents infinite loops from circular references.
   * @default 16
   */
  maxDepth?: number

  /**
   * Whether to resolve overlay xrefs.
   * Overlays are not transitively loaded (if A overlays B and B overlays C,
   * opening A does not load C).
   * @default true
   */
  resolveOverlays?: boolean
}

/**
 * Result of scanning a database for xref blocks.
 */
export interface AcXRefScanResult {
  /** All xref blocks found in the database */
  xrefs: AcXRefInfo[]
  /** Xrefs that were successfully resolved */
  resolved: string[]
  /** Xrefs that failed to resolve (file not found, parse error, etc.) */
  unresolved: Array<{ blockName: string; reason: string }>
}

/**
 * Resolves external references (xrefs) in DWG files.
 *
 * XRefs are blocks in a host DWG file that reference entities stored in
 * external DWG files. When the host file is opened, the referenced files
 * must be loaded and their model-space entities injected into the
 * corresponding block definitions.
 *
 * ## Architecture
 *
 * The resolver operates on the parsed DwgDatabase (the intermediate format
 * between raw DWG bytes and the rendered scene). It:
 *
 * 1. **Scans** BLOCK_RECORD table entries for xref flags
 * 2. **Requests** file data via a caller-supplied callback (AcXRefFileProvider)
 * 3. **Parses** the referenced DWG files using the same converter pipeline
 * 4. **Injects** model-space entities from the referenced file into the
 *    xref block definition in the host database
 * 5. **Merges** dependent table entries (layers, styles) with xref-prefixed names
 *
 * The file provider callback decouples the resolver from browser file access.
 * The host application decides how to supply files (upload, fetch, virtual FS).
 *
 * ## Usage
 *
 * ```typescript
 * const resolver = new AcXRefResolver({
 *   fileProvider: async (path) => {
 *     // Your logic to fetch the referenced DWG file
 *     const response = await fetch(`/drawings/${path}`);
 *     return response.arrayBuffer();
 *   }
 * });
 *
 * // After opening the host document
 * const result = await resolver.resolve(database);
 * console.log(`Resolved ${result.resolved.length} xrefs`);
 * ```
 */
export class AcXRefResolver {
  private _options: Required<AcXRefResolverOptions>
  /** Tracks which files are currently being resolved (cycle detection) */
  private _resolving: Set<string> = new Set()

  constructor(options: AcXRefResolverOptions = {}) {
    this._options = {
      fileProvider: options.fileProvider ?? (async () => null),
      maxDepth: options.maxDepth ?? 16,
      resolveOverlays: options.resolveOverlays ?? true
    }
  }

  /**
   * Sets or replaces the file provider callback.
   */
  set fileProvider(provider: AcXRefFileProvider) {
    this._options.fileProvider = provider
  }

  /**
   * Scans a database for xref block records without resolving them.
   * Useful for discovering what external files are referenced.
   */
  scanXRefs(database: AcDbDatabase): AcXRefInfo[] {
    const xrefs: AcXRefInfo[] = []
    const rawDb = (database as any)._rawDatabase ?? (database as any)._db
    if (!rawDb?.tables?.BLOCK_RECORD?.entries) {
      return xrefs
    }

    for (const entry of rawDb.tables.BLOCK_RECORD.entries) {
      const isXRef = !!(entry.isXRef || (entry.flags & 4))
      const isOverlay = !!(entry.isXRefOverlay || (entry.flags & 8))

      if (isXRef || isOverlay) {
        const xrefPath = entry.xrefPathName || entry.xref_pname || ''
        if (xrefPath) {
          xrefs.push({
            blockName: entry.name,
            xrefPathName: xrefPath,
            isOverlay: isOverlay,
            blockRecordHandle: entry.handle
          })
        }
      }
    }

    return xrefs
  }

  /**
   * Resolves all xrefs in the given database.
   *
   * @param database - The host drawing's database (already parsed)
   * @param hostFilePath - Path/URI of the host file (for relative path resolution)
   * @param depth - Current recursion depth (internal use)
   * @returns Scan result with resolved/unresolved status for each xref
   */
  async resolve(
    database: AcDbDatabase,
    hostFilePath?: string,
    depth: number = 0
  ): Promise<AcXRefScanResult> {
    const result: AcXRefScanResult = {
      xrefs: [],
      resolved: [],
      unresolved: []
    }

    if (depth >= this._options.maxDepth) {
      log.warn(`XRef resolution depth limit (${this._options.maxDepth}) reached`)
      return result
    }

    const xrefs = this.scanXRefs(database)
    result.xrefs = xrefs

    if (xrefs.length === 0) {
      return result
    }

    log.info(`Found ${xrefs.length} xref(s) in drawing`)

    for (const xref of xrefs) {
      // Skip overlays in nested resolution (overlays are not transitive)
      if (depth > 0 && xref.isOverlay && !this._options.resolveOverlays) {
        result.unresolved.push({
          blockName: xref.blockName,
          reason: 'Overlay xref skipped in nested resolution'
        })
        continue
      }

      // Cycle detection
      const normalizedPath = this.normalizePath(xref.xrefPathName)
      if (this._resolving.has(normalizedPath)) {
        log.warn(`Circular xref detected: ${xref.xrefPathName}`)
        result.unresolved.push({
          blockName: xref.blockName,
          reason: `Circular reference to ${xref.xrefPathName}`
        })
        continue
      }

      try {
        this._resolving.add(normalizedPath)
        const resolved = await this.resolveOneXRef(
          database,
          xref,
          hostFilePath,
          depth
        )
        if (resolved) {
          result.resolved.push(xref.blockName)
        } else {
          result.unresolved.push({
            blockName: xref.blockName,
            reason: `File not found: ${xref.xrefPathName}`
          })
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        log.error(`Failed to resolve xref '${xref.blockName}': ${message}`)
        result.unresolved.push({
          blockName: xref.blockName,
          reason: message
        })
      } finally {
        this._resolving.delete(normalizedPath)
      }
    }

    return result
  }

  /**
   * Resolves a single xref by loading and parsing the referenced file,
   * then injecting its entities into the host database.
   */
  private async resolveOneXRef(
    hostDatabase: AcDbDatabase,
    xref: AcXRefInfo,
    hostFilePath: string | undefined,
    depth: number
  ): Promise<boolean> {
    // Request file data from the provider
    const fileData = await this._options.fileProvider(
      xref.xrefPathName,
      hostFilePath
    )
    if (!fileData) {
      return false
    }

    log.info(
      `Resolving xref '${xref.blockName}' from '${xref.xrefPathName}' (${fileData.byteLength} bytes)`
    )

    // Parse the referenced DWG file into a temporary database
    const xrefDb = new AcDbDatabase()
    await xrefDb.read(fileData, { readOnly: true }, AcDbFileType.DWG)

    // Get the raw databases for direct manipulation
    const hostRaw = (hostDatabase as any)._rawDatabase ?? (hostDatabase as any)._db
    const xrefRaw = (xrefDb as any)._rawDatabase ?? (xrefDb as any)._db

    if (!hostRaw || !xrefRaw) {
      log.error('Cannot access raw database for xref resolution')
      return false
    }

    // Find the xref block record in the host database
    const hostBlockRecord = hostRaw.tables.BLOCK_RECORD.entries.find(
      (entry: any) => entry.handle === xref.blockRecordHandle
    )
    if (!hostBlockRecord) {
      log.error(`Block record not found for xref '${xref.blockName}'`)
      return false
    }

    // Extract model-space entities from the referenced file
    const xrefModelSpace = xrefRaw.tables.BLOCK_RECORD.entries.find(
      (entry: any) =>
        entry.name === '*Model_Space' || entry.name === '*MODEL_SPACE'
    )
    if (!xrefModelSpace || !xrefModelSpace.entities) {
      log.warn(`No model-space entities in xref '${xref.xrefPathName}'`)
      return false
    }

    // Inject referenced entities into the xref block definition
    hostBlockRecord.entities = xrefModelSpace.entities.map((entity: any) => ({
      ...entity,
      ownerBlockRecordSoftId: xref.blockRecordHandle
    }))

    // Merge layers from the referenced file with xref-prefixed names
    this.mergeLayers(hostRaw, xrefRaw, xref.blockName)

    // Merge line types
    this.mergeLineTypes(hostRaw, xrefRaw, xref.blockName)

    // Merge text styles
    this.mergeStyles(hostRaw, xrefRaw, xref.blockName)

    // Update entity layer references to use the prefixed names
    this.prefixEntityLayers(hostBlockRecord.entities, xref.blockName)

    log.info(
      `Resolved xref '${xref.blockName}': ${hostBlockRecord.entities.length} entities injected`
    )

    // Recursively resolve nested xrefs in the referenced file
    if (depth + 1 < this._options.maxDepth) {
      const nestedXRefs = this.scanXRefs(xrefDb)
      if (nestedXRefs.length > 0) {
        log.info(
          `Found ${nestedXRefs.length} nested xref(s) in '${xref.blockName}'`
        )
        // For overlays: don't resolve transitively
        const nestedXRefsToResolve = nestedXRefs.filter(
          (nx) => !nx.isOverlay || depth === 0
        )
        for (const nested of nestedXRefsToResolve) {
          try {
            this._resolving.add(this.normalizePath(nested.xrefPathName))
            await this.resolveOneXRef(
              hostDatabase,
              {
                ...nested,
                blockName: `${xref.blockName}|${nested.blockName}`
              },
              xref.xrefPathName,
              depth + 1
            )
          } finally {
            this._resolving.delete(this.normalizePath(nested.xrefPathName))
          }
        }
      }
    }

    return true
  }

  /**
   * Merges layers from the xref database into the host database
   * with xref-prefixed names (e.g., "xrefname|layername").
   */
  private mergeLayers(hostRaw: any, xrefRaw: any, xrefName: string) {
    if (!xrefRaw.tables?.LAYER?.entries) return

    for (const layer of xrefRaw.tables.LAYER.entries) {
      const prefixedName = `${xrefName}|${layer.name}`
      // Check if this prefixed layer already exists
      const exists = hostRaw.tables.LAYER.entries.some(
        (l: any) => l.name === prefixedName
      )
      if (!exists) {
        hostRaw.tables.LAYER.entries.push({
          ...layer,
          name: prefixedName,
          handle: `xref_${xrefName}_${layer.handle}`
        })
      }
    }
  }

  /**
   * Merges line types from the xref database into the host database.
   */
  private mergeLineTypes(hostRaw: any, xrefRaw: any, xrefName: string) {
    if (!xrefRaw.tables?.LTYPE?.entries) return

    for (const ltype of xrefRaw.tables.LTYPE.entries) {
      // Skip standard line types that already exist (ByBlock, ByLayer, Continuous)
      if (
        ltype.name === 'ByBlock' ||
        ltype.name === 'ByLayer' ||
        ltype.name === 'Continuous'
      ) {
        continue
      }

      const prefixedName = `${xrefName}|${ltype.name}`
      const exists = hostRaw.tables.LTYPE.entries.some(
        (l: any) => l.name === prefixedName
      )
      if (!exists) {
        hostRaw.tables.LTYPE.entries.push({
          ...ltype,
          name: prefixedName,
          handle: `xref_${xrefName}_${ltype.handle}`
        })
      }
    }
  }

  /**
   * Merges text styles from the xref database into the host database.
   */
  private mergeStyles(hostRaw: any, xrefRaw: any, xrefName: string) {
    if (!xrefRaw.tables?.STYLE?.entries) return

    for (const style of xrefRaw.tables.STYLE.entries) {
      const prefixedName = `${xrefName}|${style.name}`
      const exists = hostRaw.tables.STYLE.entries.some(
        (s: any) => s.name === prefixedName
      )
      if (!exists) {
        hostRaw.tables.STYLE.entries.push({
          ...style,
          name: prefixedName,
          handle: `xref_${xrefName}_${style.handle}`
        })
      }
    }
  }

  /**
   * Updates entity layer references to use xref-prefixed names.
   * Entities on layer "0" are special — they inherit from the INSERT entity's layer,
   * so they should NOT be prefixed.
   */
  private prefixEntityLayers(entities: any[], xrefName: string) {
    for (const entity of entities) {
      if (entity.layer && entity.layer !== '0') {
        entity.layer = `${xrefName}|${entity.layer}`
      }
      // Handle nested entities (e.g., ATTRIB in INSERT)
      if (entity.attribs) {
        this.prefixEntityLayers(entity.attribs, xrefName)
      }
    }
  }

  /**
   * Normalizes a file path for comparison (lowercase, forward slashes).
   */
  private normalizePath(path: string): string {
    return path.replace(/\\/g, '/').toLowerCase()
  }
}
