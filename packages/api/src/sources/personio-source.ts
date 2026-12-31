// packages/api/src/sources/personio-source.ts
import axios from 'axios'
import { XMLParser } from 'fast-xml-parser'
import { JobQuery, JobSource, SourceJob, SourceResult } from './types.js'

// Personio XML board feed: https://<slug>.jobs.personio.de/xml?language=de
// Source-slug is passed via PersonioSource constructor or env PERSONIO_SLUG.
const xmlParser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  parseAttributeValue: false,
  isArray: (name) => name === 'position' || name === 'office',
})

type XmlNode = string | number | boolean | null | undefined | XmlNode[] | { [key: string]: XmlNode }

function textContent(value: XmlNode): string {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map(textContent).join('')
  return Object.entries(value)
    .filter(([key]) => key !== ':@')
    .map(([, child]) => textContent(child))
    .join('')
}

function firstNode(value: XmlNode): XmlNode {
  return Array.isArray(value) ? value[0] : value
}

function findPositions(value: XmlNode): XmlNode[] {
  if (value == null || typeof value !== 'object') return []
  if (Array.isArray(value)) return value.flatMap(findPositions)

  const positions: XmlNode[] = []
  for (const [key, child] of Object.entries(value)) {
    if (key === 'position') {
      if (Array.isArray(child)) positions.push(...child)
      else if (child != null) positions.push(child)
    } else {
      positions.push(...findPositions(child))
    }
  }
  return positions
}

export class PersonioSource implements JobSource {
  name = 'personio'
  tier = 3 as const

  private slug: string
  private boardUrl: string

  constructor(slug?: string) {
    this.slug = slug ?? process.env.PERSONIO_SLUG ?? 'company'
    this.boardUrl = `https://${this.slug}.jobs.personio.de/xml?language=de`
  }

  async search(query: JobQuery): Promise<SourceResult> {
    if (!process.env.ENABLE_TIER3) {
      return { source: this.name, jobs: [], errors: [] }
    }

    const errors: SourceResult['errors'] = []
    const jobs: SourceJob[] = []

    try {
      const response = await axios.get(this.boardUrl, {
        timeout: 15000,
      })

      const xml = typeof response.data === 'string' ? response.data : String(response.data)
      const positions = findPositions(xmlParser.parse(xml) as XmlNode)

      for (const position of positions) {
        try {
          const job = this.toSourceJob(position)
          if (job) jobs.push(job)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          errors.push({ message: `personio position: ${message}` })
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errors.push({ message: `personio fetch: ${message}` })
    }

    return { source: this.name, jobs, errors }
  }

  private toSourceJob(position: XmlNode): SourceJob | null {
    if (position == null || typeof position !== 'object' || Array.isArray(position)) return null

    const id = textContent(position.id).trim()
    const name = textContent(position.name).trim()
    const subcompany = textContent(position.subcompany).trim()
    const office = textContent(firstNode(position.office)).trim()

    if (!id || !name) return null

    const company = subcompany || 'Unknown'
    const title = name
    const location = office || ''

    // Best-guess posting URL using the board slug and job id.
    const url = `https://${this.slug}.jobs.personio.de/en/posting/${id}`
    const sourceUrl = `https://${this.slug}.jobs.personio.de/`

    const createdAt = textContent(position.createdAt).trim()
    const publishedAt = createdAt ? new Date(createdAt).toISOString() : undefined

    const description = textContent(firstNode(position.jobDescription)).trim() || this.describe(title, company, location)

    const additionalOfficesNode = firstNode(position.additionalOffices)
    const additionalOfficeNodes =
      additionalOfficesNode != null && typeof additionalOfficesNode === 'object' && !Array.isArray(additionalOfficesNode)
        ? firstNode((additionalOfficesNode as { [key: string]: XmlNode }).office)
        : undefined
    const additionalOffices = (Array.isArray(additionalOfficeNodes) ? additionalOfficeNodes : [additionalOfficeNodes])
      .filter((node): node is XmlNode => node != null)
      .map((node) => textContent(node).trim())
    const remote = additionalOffices.some((o) => o.toLowerCase().includes('remote')) ? 'full' : 'unknown'

    return {
      title,
      company,
      url,
      location,
      description,
      sourceUrl,
      publishedAt,
      remote,
    }
  }

  private describe(title: string, company: string, location: string): string {
    return `${title} bei ${company} in ${location}.`
  }
}
