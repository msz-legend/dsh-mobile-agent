// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

/**
 * 极小 JSON 实现（解析 + 序列化），**故意不依赖 org.json**：
 *
 * - 守护进程以 app_process 运行在 /data/local/tmp，dex 越小越好（A1）；
 * - Android 单元测试跑在 mockable android.jar 上，org.json 的方法会抛 "Stub!"，
 *   自实现解析器才能让纯 JVM 单测与真机行为完全一致（AC1.1/AC1.2 可测）。
 *
 * 支持 RFC 8259 全集：对象 / 数组 / 字符串（含 \uXXXX 与代理对）/ 数字 / true/false/null。
 * 序列化保证 Http 插入顺序（LinkedHashMap），因此响应字节完全可预测 —— 便于协议测试逐字比对。
 */
sealed class JsonValue {
  class Obj : JsonValue() {
    val entries: LinkedHashMap<String, JsonValue> = LinkedHashMap()

    operator fun get(key: String): JsonValue? = entries[key]

    fun put(key: String, value: JsonValue): Obj {
      entries[key] = value
      return this
    }

    fun string(key: String): String? = (entries[key] as? Str)?.value

    fun int(key: String): Int? = (entries[key] as? Num)?.toIntOrNull()

    fun bool(key: String): Boolean? = (entries[key] as? Bool)?.value

    fun obj(key: String): Obj? = entries[key] as? Obj

    fun size(): Int = entries.size
  }

  class Arr(val items: MutableList<JsonValue> = mutableListOf()) : JsonValue() {
    fun add(value: JsonValue): Arr {
      items.add(value)
      return this
    }

    val size: Int get() = items.size
  }

  data class Str(val value: String) : JsonValue()

  /** 数字保留原始字面量，避免 id 回显时被 Double 改写（1 → "1.0"）。 */
    data class Num(val raw: String) : JsonValue() {
    fun toIntOrNull(): Int? = raw.toIntOrNull()

    fun toLongOrNull(): Long? = raw.toLongOrNull()

    fun toDoubleOrNull(): Double? = raw.toDoubleOrNull()
  }

  data class Bool(val value: Boolean) : JsonValue()

  object Null : JsonValue()
}

fun jsonObj(vararg pairs: Pair<String, JsonValue>): JsonValue.Obj {
  val obj = JsonValue.Obj()
  for ((key, value) in pairs) obj.put(key, value)
  return obj
}

fun jsonStr(value: String): JsonValue = JsonValue.Str(value)

fun jsonInt(value: Int): JsonValue = JsonValue.Num(value.toString())

fun jsonLong(value: Long): JsonValue = JsonValue.Num(value.toString())

fun jsonBool(value: Boolean): JsonValue = JsonValue.Bool(value)

class JsonParseError(message: String) : Exception(message)

object MiniJson {
  fun parse(text: String): JsonValue = Parser(text).parseDocument()

  fun stringify(value: JsonValue): String {
    val builder = StringBuilder()
    write(builder, value)
    return builder.toString()
  }

  private fun write(builder: StringBuilder, value: JsonValue) {
    when (value) {
      is JsonValue.Obj -> {
        builder.append('{')
        var first = true
        for ((key, item) in value.entries) {
          if (!first) builder.append(',')
          first = false
          writeString(builder, key)
          builder.append(':')
          write(builder, item)
        }
        builder.append('}')
      }

      is JsonValue.Arr -> {
        builder.append('[')
        for (index in value.items.indices) {
          if (index > 0) builder.append(',')
          write(builder, value.items[index])
        }
        builder.append(']')
      }

      is JsonValue.Str -> writeString(builder, value.value)
      is JsonValue.Num -> builder.append(value.raw)
      is JsonValue.Bool -> builder.append(if (value.value) "true" else "false")
      JsonValue.Null -> builder.append("null")
    }
  }

  private fun writeString(builder: StringBuilder, text: String) {
    builder.append('"')
    for (char in text) {
      when (char) {
        '"' -> builder.append("\\\"")
        '\\' -> builder.append("\\\\")
        '\b' -> builder.append("\\b")
        '\u000C' -> builder.append("\\f")
        '\n' -> builder.append("\\n")
        '\r' -> builder.append("\\r")
        '\t' -> builder.append("\\t")
        else -> {
          if (char < ' ') {
            builder.append("\\u")
            builder.append(char.code.toString(16).padStart(4, '0'))
          } else {
            builder.append(char)
          }
        }
      }
    }
    builder.append('"')
  }

  private class Parser(private val text: String) {
    private var index = 0

    fun parseDocument(): JsonValue {
      skipWhitespace()
      if (index >= text.length) throw JsonParseError("empty document")
      val value = parseValue()
      skipWhitespace()
      if (index != text.length) throw JsonParseError("trailing content at " + index)
      return value
    }

    private fun parseValue(): JsonValue {
      if (index >= text.length) throw JsonParseError("unexpected end of input")
      return when (text[index]) {
        '{' -> parseObject()
        '[' -> parseArray()
        '"' -> JsonValue.Str(parseString())
        't' -> literal("true", JsonValue.Bool(true))
        'f' -> literal("false", JsonValue.Bool(false))
        'n' -> literal("null", JsonValue.Null)
        else -> parseNumber()
      }
    }

    private fun literal(raw: String, value: JsonValue): JsonValue {
      if (!text.regionMatches(index, raw, 0, raw.length)) {
        throw JsonParseError("invalid literal at " + index)
      }
      index += raw.length
      return value
    }

    private fun parseObject(): JsonValue.Obj {
      index += 1
      val obj = JsonValue.Obj()
      skipWhitespace()
      if (index < text.length && text[index] == '}') {
        index += 1
        return obj
      }
      while (true) {
        skipWhitespace()
        if (index >= text.length || text[index] != '"') throw JsonParseError("expected key at " + index)
        val key = parseString()
        skipWhitespace()
        if (index >= text.length || text[index] != ':') throw JsonParseError("expected ':' at " + index)
        index += 1
        skipWhitespace()
        obj.entries[key] = parseValue()
        skipWhitespace()
        if (index >= text.length) throw JsonParseError("unterminated object")
        when (text[index]) {
          ',' -> index += 1
          '}' -> {
            index += 1
            return obj
          }

          else -> throw JsonParseError("expected ',' or '}' at " + index)
        }
      }
    }

    private fun parseArray(): JsonValue.Arr {
      index += 1
      val array = JsonValue.Arr()
      skipWhitespace()
      if (index < text.length && text[index] == ']') {
        index += 1
        return array
      }
      while (true) {
        skipWhitespace()
        array.items.add(parseValue())
        skipWhitespace()
        if (index >= text.length) throw JsonParseError("unterminated array")
        when (text[index]) {
          ',' -> index += 1
          ']' -> {
            index += 1
            return array
          }

          else -> throw JsonParseError("expected ',' or ']' at " + index)
        }
      }
    }

    private fun parseString(): String {
      index += 1
      val builder = StringBuilder()
      while (true) {
        if (index >= text.length) throw JsonParseError("unterminated string")
        val char = text[index]
        index += 1
        when {
          char == '"' -> return builder.toString()
          char == '\\' -> {
            if (index >= text.length) throw JsonParseError("unterminated escape")
            when (val escaped = text[index]) {
              '"' -> {
                index += 1
                builder.append('"')
              }

              '\\' -> {
                index += 1
                builder.append('\\')
              }

              '/' -> {
                index += 1
                builder.append('/')
              }

              'b' -> {
                index += 1
                builder.append('\b')
              }

              'f' -> {
                index += 1
                builder.append('\u000C')
              }

              'n' -> {
                index += 1
                builder.append('\n')
              }

              'r' -> {
                index += 1
                builder.append('\r')
              }

              't' -> {
                index += 1
                builder.append('\t')
              }

              'u' -> {
                index += 1
                if (index + 4 > text.length) throw JsonParseError("invalid unicode escape")
                var code = 0
                for (offset in 0 until 4) {
                  val digit = hexDigit(text[index + offset])
                  if (digit < 0) throw JsonParseError("invalid unicode escape")
                  code = (code shl 4) or digit
                }
                builder.append(code.toChar())
                index += 4
              }

              else -> throw JsonParseError("invalid escape " + escaped)
            }
          }

          else -> builder.append(char)
        }
      }
    }

    private fun hexDigit(char: Char): Int {
      return when (char) {
        in '0'..'9' -> char - '0'
        in 'a'..'f' -> char - 'a' + 10
        in 'A'..'F' -> char - 'A' + 10
        else -> -1
      }
    }

    private fun parseNumber(): JsonValue.Num {
      val start = index
      if (index < text.length && (text[index] == '-' || text[index] == '+')) index += 1
      var digits = 0
      while (index < text.length && text[index].isDigit()) {
        index += 1
        digits += 1
      }
      if (digits == 0) throw JsonParseError("invalid number at " + start)
      if (index < text.length && text[index] == '.') {
        index += 1
        var fraction = 0
        while (index < text.length && text[index].isDigit()) {
          index += 1
          fraction += 1
        }
        if (fraction == 0) throw JsonParseError("invalid fraction at " + start)
      }
      if (index < text.length && (text[index] == 'e' || text[index] == 'E')) {
        index += 1
        if (index < text.length && (text[index] == '-' || text[index] == '+')) index += 1
        var exponent = 0
        while (index < text.length && text[index].isDigit()) {
          index += 1
          exponent += 1
        }
        if (exponent == 0) throw JsonParseError("invalid exponent at " + start)
      }
      return JsonValue.Num(text.substring(start, index))
    }

    private fun skipWhitespace() {
      while (index < text.length) {
        when (text[index]) {
          ' ', '\t', '\n', '\r', '\uFEFF' -> index += 1
          else -> return
        }
      }
    }
  }
}
