import { randomBytes } from 'node:crypto'

import {
  createPool,
  type Pool,
  type PoolOptions,
  type QueryResult,
  type ResultSetHeader,
  type RowDataPacket,
} from 'mysql2/promise'

import type { AppConfig } from '../config.js'

export type DatabaseStatus = {
  enabled: boolean
  connected: boolean
  error?: string
}

export type DnsmgrUserSessionMaterial = {
  id: number
  password: string
  systemKey: string
}

export class DatabaseClient {
  private readonly pool?: Pool
  private readonly configTable: string
  private readonly logTable: string
  private readonly userTable: string

  constructor(config: AppConfig['database']) {
    this.configTable = `${config.tablePrefix}config`
    this.logTable = `${config.tablePrefix}log`
    this.userTable = `${config.tablePrefix}user`
    if (!config.enabled) return

    const options: PoolOptions = {
      ...(config.socketPath
        ? { socketPath: config.socketPath }
        : { host: config.host, port: config.port }),
      user: config.user,
      password: config.password,
      database: config.name,
      connectionLimit: config.connectionLimit,
      connectTimeout: config.connectTimeoutMs,
      waitForConnections: true,
      enableKeepAlive: true,
      charset: config.charset,
      ...(config.ssl ? { ssl: { rejectUnauthorized: true } } : {}),
    }
    this.pool = createPool(options)
  }

  get enabled(): boolean {
    return Boolean(this.pool)
  }

  async query<T extends QueryResult>(sql: string, values: unknown[] = []): Promise<T> {
    if (!this.pool) throw new Error('数据库连接未启用')
    const [result] = await this.pool.query(sql, values)
    return result as T
  }

  async getConfigValues(keys: string[]): Promise<Record<string, string>> {
    if (!this.pool || keys.length === 0) return {}
    const placeholders = keys.map(() => '?').join(',')
    const rows = await this.query<Array<RowDataPacket & { key: string; value: string | null }>>(
      `SELECT \`key\`, \`value\` FROM \`${this.configTable}\` WHERE \`key\` IN (${placeholders})`,
      keys,
    )
    return Object.fromEntries(rows.map((row) => [row.key, row.value ?? '']))
  }

  async getUsernamesByIds(ids: number[]): Promise<Map<number, string>> {
    if (!this.pool || ids.length === 0) return new Map()
    const placeholders = ids.map(() => '?').join(',')
    const rows = await this.query<Array<RowDataPacket & { id: number; username: string }>>(
      `SELECT \`id\`, \`username\` FROM \`${this.userTable}\` WHERE \`id\` IN (${placeholders})`,
      ids,
    )
    return new Map(rows.map((row) => [Number(row.id), row.username]))
  }

  async updateConfigJsonObjectEntry(
    key: string,
    entryKey: string,
    entryValue: string | null,
  ): Promise<void> {
    if (!this.pool) throw new Error('数据库连接未启用')

    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const rows = await connection.query<Array<RowDataPacket & { value: string | null }>>(
        `SELECT \`value\` FROM \`${this.configTable}\` WHERE \`key\` = ? LIMIT 1 FOR UPDATE`,
        [key],
      )
      let entries: Record<string, string> = {}
      const stored = rows[0][0]?.value
      if (stored) {
        try {
          const parsed = JSON.parse(stored) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            entries = Object.fromEntries(Object.entries(parsed).flatMap(([storedKey, value]) => (
              typeof value === 'string' ? [[storedKey, value]] : []
            )))
          }
        } catch {
          throw new Error('DCV 模板绑定配置格式不合法')
        }
      }
      if (entryValue === null) delete entries[entryKey]
      else entries[entryKey] = entryValue
      const value = JSON.stringify(entries)
      if (Buffer.byteLength(value, 'utf8') > 60_000) {
        throw new Error('DCV 模板绑定数量过多')
      }
      await connection.query(
        `INSERT INTO \`${this.configTable}\` (\`key\`, \`value\`) VALUES (?, ?) ON DUPLICATE KEY UPDATE \`value\` = ?`,
        [key, value, value],
      )
      await connection.commit()
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  async prepareManagedUserSession(
    username: string,
    clientIp = '',
  ): Promise<DnsmgrUserSessionMaterial> {
    if (!this.pool) throw new Error('数据库连接未启用')
    if (Array.from(username).length > 64) throw new Error('统一身份用户名不能超过 64 个字符')

    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const configRows = await connection.query<Array<RowDataPacket & { value: string | null }>>(
        `SELECT \`value\` FROM \`${this.configTable}\` WHERE \`key\` = 'sys_key' LIMIT 1`,
      )
      const systemKey = configRows[0][0]?.value
      if (!systemKey) throw new Error('dnsmgr 缺少 config.sys_key')

      const userRows = await connection.query<Array<RowDataPacket & {
        id: number
        password: string
        status: number
      }>>(
        `SELECT \`id\`, \`password\`, \`status\` FROM \`${this.userTable}\` WHERE \`username\` = ? ORDER BY \`id\` ASC LIMIT 1 FOR UPDATE`,
        [username],
      )
      let user = userRows[0][0]
      if (!user) {
        const password = `$dnsmgr-helper$${randomBytes(32).toString('base64url')}`
        const result = await connection.query<ResultSetHeader>(
          `INSERT INTO \`${this.userTable}\` (\`username\`, \`password\`, \`is_api\`, \`apikey\`, \`level\`, \`regtime\`, \`lasttime\`, \`totp_open\`, \`totp_secret\`, \`status\`) VALUES (?, ?, 0, NULL, 1, NOW(), NOW(), 0, NULL, 1)`,
          [username, password],
        )
        user = { id: result[0].insertId, password, status: 1 } as typeof userRows[0][number]
      }

      if (Number(user.status) !== 1) throw new Error('dnsmgr 用户已被禁用')
      if (userRows[0][0]) {
        await connection.query(
          `UPDATE \`${this.userTable}\` SET \`lasttime\` = NOW() WHERE \`id\` = ?`,
          [user.id],
        )
      }

      await connection.query(
        `INSERT INTO \`${this.logTable}\` (\`uid\`, \`action\`, \`data\`, \`addtime\`) VALUES (?, ?, ?, NOW())`,
        [user.id, 'CAS 登录后台', `IP:${clientIp}`],
      )
      await connection.commit()
      return { id: Number(user.id), password: String(user.password), systemKey }
    } catch (error) {
      await connection.rollback()
      throw error
    } finally {
      connection.release()
    }
  }

  async status(): Promise<DatabaseStatus> {
    if (!this.pool) return { enabled: false, connected: false }

    try {
      await this.pool.query('SELECT 1')
      return { enabled: true, connected: true }
    } catch (error) {
      return {
        enabled: true,
        connected: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async close(): Promise<void> {
    await this.pool?.end()
  }
}
