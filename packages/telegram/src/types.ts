/** The slice of Bot API update objects the adapter reads. */
export interface TgUser {
  id: number
  is_bot?: boolean
  username?: string
}

export interface TgChat {
  id: number
  type?: string
  is_forum?: boolean
}

export interface TgEntity {
  type: string
  offset: number
  length: number
  user?: TgUser
}

export interface TgDocumentLike {
  file_id?: string
}

export interface TgMessage {
  message_id: number
  date?: number
  edit_date?: number
  chat: TgChat
  from?: TgUser
  /** Forum topic id for messages inside a topic. */
  message_thread_id?: number
  is_topic_message?: boolean
  text?: string
  caption?: string
  entities?: TgEntity[]
  caption_entities?: TgEntity[]
  reply_to_message?: TgMessage
  document?: TgDocumentLike
  photo?: unknown[]
  video?: unknown
  audio?: unknown
  voice?: unknown
  migrate_to_chat_id?: number
  migrate_from_chat_id?: number
}

export interface TgCallbackQuery {
  id: string
  from: TgUser
  message?: TgMessage
  data?: string
}

export interface TgUpdate {
  update_id: number
  message?: TgMessage
  edited_message?: TgMessage
  callback_query?: TgCallbackQuery
}
