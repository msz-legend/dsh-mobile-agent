package com.dsh.mobilebridge

import android.content.ComponentName
import android.content.Intent
import android.os.Bundle
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Spinner
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import com.dsh.mobilebridge.control.FrameCodec
import com.dsh.mobilebridge.control.PersonalAgentBus
import com.dsh.mobilebridge.control.RuleForm
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicInteger

/**
 * 个人智能体原生页（Personal Agent V1.0 切片 2）。
 *
 * 数据来自已认证控制通道的 personal_agent_state 帧；所有动作都经
 * personal_agent_act 帧交给 PC 侧执行，不在手机上直接操作系统或写库。
 * 审批决策仍走 approval-bridge 的白名单与逐次审批语义，手机页面只是入口。
 */
class PersonalAgentActivity : AppCompatActivity() {
    private val requestSeq = AtomicInteger(1)
    private var focusApprovalId: String? = null
    private var ackHandler: ((JSONObject) -> Unit)? = null
    /** 规则操作回执：requestId → 成功提示文案（仅 UI 线程读写）。 */
    private val pendingRuleAck = mutableMapOf<String, String>()

    private lateinit var statusText: TextView
    private lateinit var killSwitchBtn: Button
    private lateinit var refreshBtn: Button
    private lateinit var permissionBar: LinearLayout
    private lateinit var permissionText: TextView
    private lateinit var permissionBtn: Button
    private lateinit var addRuleBtn: Button
    private lateinit var rulesEmpty: TextView
    private lateinit var rulesList: LinearLayout
    private lateinit var approvalsEmpty: TextView
    private lateinit var approvalsList: LinearLayout
    private lateinit var runsEmpty: TextView
    private lateinit var runsList: LinearLayout
    private lateinit var inboxEmpty: TextView
    private lateinit var inboxList: LinearLayout
    private lateinit var deadLettersEmpty: TextView
    private lateinit var deadLettersList: LinearLayout

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_personal_agent)
        title = getString(R.string.personal_agent_title)
        focusApprovalId = intent?.getStringExtra(PhoneNotify.EXTRA_APPROVAL_ID)?.trim()?.ifEmpty { null }

        statusText = findViewById(R.id.paStatusText)
        killSwitchBtn = findViewById(R.id.paKillSwitchBtn)
        refreshBtn = findViewById(R.id.paRefreshBtn)
        permissionBar = findViewById(R.id.paPermissionBar)
        permissionText = findViewById(R.id.paPermissionText)
        permissionBtn = findViewById(R.id.paPermissionBtn)
        addRuleBtn = findViewById(R.id.paAddRuleBtn)
        rulesEmpty = findViewById(R.id.paRulesEmpty)
        rulesList = findViewById(R.id.paRulesList)
        approvalsEmpty = findViewById(R.id.paApprovalsEmpty)
        approvalsList = findViewById(R.id.paApprovalsList)
        runsEmpty = findViewById(R.id.paRunsEmpty)
        runsList = findViewById(R.id.paRunsList)
        inboxEmpty = findViewById(R.id.paInboxEmpty)
        inboxList = findViewById(R.id.paInboxList)
        deadLettersEmpty = findViewById(R.id.paDeadLettersEmpty)
        deadLettersList = findViewById(R.id.paDeadLettersList)

        refreshBtn.setOnClickListener { requestState() }
        killSwitchBtn.setOnClickListener {
            val enabled = killSwitchBtn.tag != true
            sendAct("kill_switch", null, mapOf("enabled" to enabled))
        }
        permissionBtn.setOnClickListener {
            runCatching { startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)) }
                .onFailure { toast(R.string.personal_agent_action_failed, it.message.orEmpty()) }
        }
        addRuleBtn.setOnClickListener { showRuleDialog(null) }

        val handler: (JSONObject) -> Unit = { state -> runOnUiThread { render(state) } }
        ackHandler = handler
        PersonalAgentBus.onState = handler
        requestState()
    }

    override fun onDestroy() {
        if (ackHandler != null && PersonalAgentBus.onState === ackHandler) {
            PersonalAgentBus.onState = null
        }
        ackHandler = null
        super.onDestroy()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        intent.getStringExtra(PhoneNotify.EXTRA_APPROVAL_ID)?.trim()?.ifEmpty { null }?.let {
            focusApprovalId = it
            requestState()
        }
    }

    private fun requestState() {
        val frame = FrameCodec.encodePersonalAgentStateRequest("pa-${requestSeq.getAndIncrement()}")
        if (!PersonalAgentBus.send(frame)) {
            statusText.setText(R.string.personal_agent_offline)
        }
    }

    private fun sendAct(
        op: String,
        targetId: String? = null,
        extra: Map<String, Any?> = emptyMap(),
        ackSuccess: String? = null,
    ) {
        val requestId = "pa-${requestSeq.getAndIncrement()}"
        if (ackSuccess != null) pendingRuleAck[requestId] = ackSuccess
        val frame = FrameCodec.encodePersonalAgentAct(requestId, op, targetId, extra)
        if (!PersonalAgentBus.send(frame)) {
            pendingRuleAck.remove(requestId)
            toast(R.string.personal_agent_action_failed, getString(R.string.personal_agent_offline))
        }
    }

    /** 规则增删改的回执只在 render 里消费一次；过期/未知回执（例如刷新状态帧）忽略。 */
    private fun renderRuleAck(state: JSONObject) {
        val ackRequestId = state.optString("ackRequestId", "")
        if (ackRequestId.isEmpty()) return
        val successText = pendingRuleAck.remove(ackRequestId) ?: return
        if (state.optBoolean("ok", false)) {
            Toast.makeText(this, successText, Toast.LENGTH_SHORT).show()
        } else {
            toast(R.string.personal_agent_action_failed, RuleForm.errorText(state.optString("error", "")))
        }
    }

    private fun render(state: JSONObject) {
        if (state.optString("type", "") != "personal_agent_state") return
        renderRuleAck(state)
        val health = state.optJSONObject("health") ?: JSONObject()
        val ok = health.optBoolean("ok", false)
        val killSwitch = health.optBoolean("killSwitch", false)
        val pending = health.optInt("pendingApprovals", 0)
        val unread = health.optInt("inboxUnread", 0)
        val dead = health.optInt("deadLetters", 0)
        statusText.text = getString(
            R.string.personal_agent_health_summary,
            getString(if (ok) R.string.personal_agent_health_ok else R.string.personal_agent_health_bad),
            getString(if (killSwitch) R.string.personal_agent_enabled else R.string.personal_agent_disabled),
            pending, unread, dead,
        )
        killSwitchBtn.tag = killSwitch
        killSwitchBtn.setText(
            if (killSwitch) R.string.personal_agent_kill_switch_off else R.string.personal_agent_kill_switch_on,
        )
        renderPermission()

        renderList(
            state.optJSONArray("rules"), rulesEmpty, rulesList,
            emptyText = R.string.personal_agent_empty_rules,
        ) { item -> renderRule(item) }
        renderList(
            state.optJSONArray("approvals"), approvalsEmpty, approvalsList,
            emptyText = R.string.personal_agent_empty_approvals,
        ) { item -> renderApproval(item) }
        renderList(
            state.optJSONArray("runs"), runsEmpty, runsList,
            emptyText = R.string.personal_agent_empty_runs,
        ) { item -> renderRun(item) }
        renderList(
            state.optJSONArray("inbox"), inboxEmpty, inboxList,
            emptyText = R.string.personal_agent_empty_inbox,
        ) { item -> renderInbox(item) }
        renderList(
            state.optJSONArray("deadLetters"), deadLettersEmpty, deadLettersList,
            emptyText = R.string.personal_agent_empty_dead_letters,
        ) { item -> renderDeadLetter(item) }
    }

    private fun renderPermission() {
        val granted = notificationAccessGranted()
        permissionBar.visibility = View.VISIBLE
        permissionText.setText(
            if (granted) R.string.personal_agent_notification_access_granted
            else R.string.personal_agent_notification_access_missing,
        )
        permissionBtn.visibility = if (granted) View.GONE else View.VISIBLE
    }

    private fun notificationAccessGranted(): Boolean {
        val enabled = Settings.Secure.getString(contentResolver, "enabled_notification_listeners").orEmpty()
        if (enabled.isEmpty()) return false
        val self = ComponentName(this, "com.dsh.mobilebridge.control.NotificationEventService").flattenToString()
        return enabled.split(':').any { it.trim() == self || it.trim().startsWith("com.dsh.mobilebridge/") }
    }

    private fun renderList(
        items: JSONArray?,
        empty: TextView,
        container: LinearLayout,
        emptyText: Int,
        renderItem: (JSONObject) -> View,
    ) {
        container.removeAllViews()
        val count = items?.length() ?: 0
        empty.visibility = if (count == 0) View.VISIBLE else View.GONE
        empty.setText(emptyText)
        for (i in 0 until count) {
            val item = items?.optJSONObject(i) ?: continue
            container.addView(renderItem(item))
        }
    }

    private fun cardContainer(focused: Boolean = false): LinearLayout =
        LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(getColor(if (focused) R.color.primary_light else R.color.white))
            setPadding(dp(10), dp(8), dp(10), dp(8))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { bottomMargin = dp(6) }
        }

    private fun cardLine(parent: LinearLayout, text: String, sizeSp: Float = 13f): TextView =
        TextView(this).apply {
            this.text = text
            setTextColor(getColor(R.color.text_primary))
            textSize = sizeSp
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT,
            )
        }.also { parent.addView(it) }

    private fun buttonRow(parent: LinearLayout): LinearLayout =
        LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.END
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(4) }
        }.also { parent.addView(it) }

    private fun actionButton(parent: LinearLayout, label: Int, onClick: () -> Unit): Button =
        Button(this).apply {
            setText(label)
            isAllCaps = false
            textSize = 12f
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { leftMargin = dp(4) }
            setOnClickListener { onClick() }
        }.also { parent.addView(it) }

    private fun renderRule(rule: JSONObject): View {
        val id = rule.optString("id")
        val name = RuleForm.displayName(rule)
        val enabled = rule.optBoolean("enabled", true)
        val mode = if (rule.optString("mode", RuleForm.MODE_SHADOW) == RuleForm.MODE_EXECUTE) {
            RuleForm.MODE_EXECUTE
        } else {
            RuleForm.MODE_SHADOW
        }
        val card = cardContainer()
        cardLine(card, name, 14f)
        cardLine(card, "触发：" + RuleForm.triggerSummary(rule), 12f)
        cardLine(card, "动作：" + RuleForm.actionSummary(rule), 12f)
        cardLine(
            card,
            getString(if (enabled) R.string.personal_agent_rule_enabled else R.string.personal_agent_rule_disabled) +
                " · " + RuleForm.modeLabel(mode),
            12f,
        )
        val row = buttonRow(card)
        actionButton(row, R.string.personal_agent_rule_edit) { showRuleDialog(rule) }
        actionButton(
            row,
            if (enabled) R.string.personal_agent_rule_disable else R.string.personal_agent_rule_enable,
        ) {
            sendAct(
                "rule_toggle", id, mapOf("enabled" to !enabled),
                ackSuccess = getString(
                    if (enabled) R.string.personal_agent_rule_disabled_toast
                    else R.string.personal_agent_rule_enabled_toast,
                ),
            )
        }
        actionButton(row, R.string.personal_agent_rule_delete) { confirmDeleteRule(id, name) }
        return card
    }

    private fun confirmDeleteRule(id: String, name: String) {
        AlertDialog.Builder(this)
            .setTitle(R.string.personal_agent_rule_delete_title)
            .setMessage(getString(R.string.personal_agent_rule_delete_message, name))
            .setPositiveButton(R.string.personal_agent_rule_delete) { _, _ ->
                sendAct("rule_delete", id, ackSuccess = getString(R.string.personal_agent_rule_deleted))
            }
            .setNegativeButton(R.string.personal_agent_cancel, null)
            .show()
    }

    private fun spinnerAdapter(labels: List<String>): ArrayAdapter<String> =
        ArrayAdapter(this, android.R.layout.simple_spinner_item, labels).apply {
            setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
        }

    private fun showRuleDialog(existing: JSONObject?) {
        val view = layoutInflater.inflate(R.layout.dialog_rule_editor, null)
        val nameInput = view.findViewById<EditText>(R.id.ruleName)
        val triggerSpinner = view.findViewById<Spinner>(R.id.ruleTrigger)
        val pkgRow = view.findViewById<View>(R.id.rulePkgRow)
        val pkgInput = view.findViewById<EditText>(R.id.rulePkg)
        val titleRow = view.findViewById<View>(R.id.ruleTitleRow)
        val titleInput = view.findViewById<EditText>(R.id.ruleTitleContains)
        val hasContentCheck = view.findViewById<CheckBox>(R.id.ruleHasContent)
        val scheduleRow = view.findViewById<View>(R.id.ruleScheduleRow)
        val scheduleInput = view.findViewById<EditText>(R.id.ruleScheduleAt)
        val actionSpinner = view.findViewById<Spinner>(R.id.ruleAction)
        val actionNote = view.findViewById<TextView>(R.id.ruleActionNote)
        val notifyRow = view.findViewById<View>(R.id.ruleNotifyRow)
        val notifyTitleInput = view.findViewById<EditText>(R.id.ruleNotifyTitle)
        val notifyBodyInput = view.findViewById<EditText>(R.id.ruleNotifyBody)
        val agentRow = view.findViewById<View>(R.id.ruleAgentRow)
        val promptInput = view.findViewById<EditText>(R.id.rulePrompt)
        val memoryRow = view.findViewById<View>(R.id.ruleMemoryRow)
        val memoryInput = view.findViewById<EditText>(R.id.ruleMemoryText)
        val modeSpinner = view.findViewById<Spinner>(R.id.ruleMode)

        val draft = RuleForm.draftOf(existing)
        nameInput.setText(draft.name)
        pkgInput.setText(draft.packageName)
        titleInput.setText(draft.titleContains)
        hasContentCheck.isChecked = draft.hasContent
        scheduleInput.setText(draft.scheduleAt)
        notifyTitleInput.setText(draft.notifyTitle)
        notifyBodyInput.setText(draft.notifyBody)
        promptInput.setText(draft.prompt)
        memoryInput.setText(draft.memoryText)

        triggerSpinner.adapter = spinnerAdapter(RuleForm.TRIGGER_EVENTS.map { RuleForm.triggerLabel(it) })
        triggerSpinner.setSelection(RuleForm.TRIGGER_EVENTS.indexOf(draft.triggerEvent).coerceAtLeast(0))

        val actionEditable = draft.actionEditable
        if (actionEditable) {
            actionSpinner.adapter = spinnerAdapter(RuleForm.ACTION_TYPES.map { RuleForm.actionLabel(it) })
            actionSpinner.setSelection(RuleForm.ACTION_TYPES.indexOf(draft.actionType).coerceAtLeast(0))
        } else {
            actionSpinner.visibility = View.GONE
            actionNote.visibility = View.VISIBLE
            actionNote.text = getString(
                R.string.personal_agent_rule_action_readonly, RuleForm.actionLabel(draft.actionType),
            )
        }

        modeSpinner.adapter = spinnerAdapter(RuleForm.MODES.map { RuleForm.modeItemLabel(it) })
        modeSpinner.setSelection(RuleForm.MODES.indexOf(draft.mode).coerceAtLeast(0))

        fun selectedEvent(): String =
            RuleForm.TRIGGER_EVENTS[triggerSpinner.selectedItemPosition.coerceIn(0, RuleForm.TRIGGER_EVENTS.size - 1)]

        fun selectedAction(): String =
            if (actionEditable) {
                RuleForm.ACTION_TYPES[actionSpinner.selectedItemPosition.coerceIn(0, RuleForm.ACTION_TYPES.size - 1)]
            } else {
                draft.actionType
            }

        fun syncVisibility() {
            val event = selectedEvent()
            val notification = event == RuleForm.TRIGGER_NOTIFICATION
            pkgRow.visibility = if (notification || event == RuleForm.TRIGGER_FOREGROUND) View.VISIBLE else View.GONE
            titleRow.visibility = if (notification) View.VISIBLE else View.GONE
            scheduleRow.visibility = if (event == RuleForm.TRIGGER_SCHEDULE) View.VISIBLE else View.GONE
            if (actionEditable) {
                val action = selectedAction()
                notifyRow.visibility = if (action == RuleForm.ACTION_NOTIFY) View.VISIBLE else View.GONE
                agentRow.visibility = if (action == RuleForm.ACTION_AGENT) View.VISIBLE else View.GONE
                memoryRow.visibility = if (action == RuleForm.ACTION_MEMORY) View.VISIBLE else View.GONE
            } else {
                notifyRow.visibility = View.GONE
                agentRow.visibility = View.GONE
                memoryRow.visibility = View.GONE
            }
        }

        triggerSpinner.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                syncVisibility()
            }

            override fun onNothingSelected(parent: AdapterView<*>?) {}
        }
        if (actionEditable) {
            actionSpinner.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
                override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                    syncVisibility()
                }

                override fun onNothingSelected(parent: AdapterView<*>?) {}
            }
        }
        syncVisibility()

        val titleRes = if (existing == null) R.string.personal_agent_rule_new_title else R.string.personal_agent_rule_edit_title
        val dialog = AlertDialog.Builder(this)
            .setTitle(titleRes)
            .setView(view)
            .setPositiveButton(R.string.personal_agent_save, null)
            .setNegativeButton(R.string.personal_agent_cancel, null)
            .create()
        dialog.show()
        dialog.getButton(AlertDialog.BUTTON_POSITIVE)?.setOnClickListener {
            val event = selectedEvent()
            val action = selectedAction()
            val scheduleAt = scheduleInput.text.toString().trim()
            if (event == RuleForm.TRIGGER_SCHEDULE && !RuleForm.isTimeValid(scheduleAt)) {
                toast(
                    R.string.personal_agent_action_failed,
                    getString(R.string.personal_agent_rule_schedule_invalid),
                )
                return@setOnClickListener
            }
            if (actionEditable && action == RuleForm.ACTION_AGENT && promptInput.text.toString().trim().isEmpty()) {
                toast(
                    R.string.personal_agent_action_failed,
                    getString(R.string.personal_agent_rule_prompt_required),
                )
                return@setOnClickListener
            }
            if (actionEditable && action == RuleForm.ACTION_MEMORY && memoryInput.text.toString().trim().isEmpty()) {
                toast(
                    R.string.personal_agent_action_failed,
                    getString(R.string.personal_agent_rule_memory_required),
                )
                return@setOnClickListener
            }
            val mode = RuleForm.MODES[modeSpinner.selectedItemPosition.coerceIn(0, RuleForm.MODES.size - 1)]
            val next = draft.copy(
                name = nameInput.text.toString(),
                triggerEvent = event,
                packageName = pkgInput.text.toString(),
                titleContains = titleInput.text.toString(),
                hasContent = hasContentCheck.isChecked,
                scheduleAt = scheduleAt,
                actionType = action,
                notifyTitle = notifyTitleInput.text.toString(),
                notifyBody = notifyBodyInput.text.toString(),
                prompt = promptInput.text.toString(),
                memoryText = memoryInput.text.toString(),
                mode = mode,
            )
            val rule = RuleForm.build(existing, next)
            val ruleId = existing?.optString("id")?.takeIf { it.isNotEmpty() }
            sendAct(
                "rule_save", ruleId, mapOf("rule" to rule),
                ackSuccess = getString(R.string.personal_agent_rule_saved),
            )
            dialog.dismiss()
        }
    }

    private fun renderApproval(item: JSONObject): View {
        val id = item.optString("id")
        val card = cardContainer(focused = id == focusApprovalId)
        cardLine(
            card,
            getString(
                R.string.personal_agent_approval_line,
                item.optString("action").ifEmpty { getString(R.string.personal_agent_unknown) },
                item.optString("risk").ifEmpty { getString(R.string.personal_agent_unknown) },
                item.optString("ruleId").ifEmpty { getString(R.string.personal_agent_unknown) },
                item.optString("triggerSource").ifEmpty { getString(R.string.personal_agent_unknown) },
            ),
        )
        val row = buttonRow(card)
        actionButton(row, R.string.personal_agent_allow_once) {
            sendAct("approval_decide", id, mapOf("decision" to "once"))
        }
        if (!item.optBoolean("noAlways", false)) {
            actionButton(row, R.string.personal_agent_always_allow) {
                sendAct("approval_decide", id, mapOf("decision" to "always"))
            }
        }
        actionButton(row, R.string.personal_agent_reject) {
            sendAct("approval_decide", id, mapOf("decision" to "reject"))
        }
        return card
    }

    private fun renderRun(item: JSONObject): View {
        val id = item.optString("id")
        val card = cardContainer()
        cardLine(
            card,
            getString(
                R.string.personal_agent_run_line,
                item.optString("status").ifEmpty { getString(R.string.personal_agent_unknown) },
                item.optString("ruleId").ifEmpty { getString(R.string.personal_agent_unknown) },
                item.optString("model").ifEmpty { getString(R.string.personal_agent_unknown) },
                item.optInt("inputTokens", 0),
                item.optInt("outputTokens", 0),
                item.optInt("latencyMs", 0),
            ),
        )
        val stepsText = TextView(this).apply {
            visibility = View.GONE
            text = formatSteps(item.optJSONArray("steps"))
            textSize = 12f
            setTextColor(getColor(R.color.text_secondary))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(4) }
        }
        card.addView(stepsText)
        val row = buttonRow(card)
        actionButton(row, R.string.personal_agent_view_steps) {
            val expanded = stepsText.visibility == View.VISIBLE
            stepsText.visibility = if (expanded) View.GONE else View.VISIBLE
            (row.getChildAt(0) as? Button)?.setText(
                if (expanded) R.string.personal_agent_view_steps else R.string.personal_agent_hide_steps,
            )
        }
        val status = item.optString("status")
        if (status == "running" || status == "waiting_approval") {
            actionButton(row, R.string.personal_agent_cancel_run) { sendAct("run_cancel", id) }
        }
        return card
    }

    private fun formatSteps(steps: JSONArray?): String {
        if (steps == null || steps.length() == 0) return "—"
        return (0 until steps.length()).joinToString("\n") { i ->
            val step = steps.optJSONObject(i) ?: return@joinToString ""
            val kind = step.optString("kind", "step")
            val tool = step.optString("tool", "")
            val error = step.optString("error", "")
            listOf(kind, tool.ifEmpty { null }, error.ifEmpty { null }).filterNotNull().joinToString(" · ")
        }
    }

    private fun renderInbox(item: JSONObject): View {
        val id = item.optString("id")
        val card = cardContainer()
        cardLine(
            card,
            getString(
                R.string.personal_agent_inbox_line,
                item.optString("title").ifEmpty { item.optString("kind") },
                item.optInt("priority", 0),
                item.optString("createdAt").ifEmpty { getString(R.string.personal_agent_unknown) },
            ),
        )
        val row = buttonRow(card)
        actionButton(row, R.string.personal_agent_mark_read) { sendAct("inbox_read", id) }
        actionButton(row, R.string.personal_agent_dismiss) { sendAct("inbox_dismiss", id) }
        return card
    }

    private fun renderDeadLetter(item: JSONObject): View {
        val id = item.optString("id")
        val card = cardContainer()
        cardLine(
            card,
            getString(
                R.string.personal_agent_dead_letter_line,
                item.optString("jobType").ifEmpty { getString(R.string.personal_agent_unknown) },
                item.optString("errorCode").ifEmpty { getString(R.string.personal_agent_unknown) },
                item.optInt("attempts", 0),
            ),
        )
        val row = buttonRow(card)
        actionButton(row, R.string.personal_agent_replay) { sendAct("job_replay", id) }
        return card
    }

    private fun toast(textRes: Int, detail: String) {
        Toast.makeText(this, getString(textRes, detail), Toast.LENGTH_SHORT).show()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
