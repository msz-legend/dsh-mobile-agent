// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.content.pm.ActivityInfo
import android.os.Bundle
import android.util.Log
import android.view.View
import android.view.WindowManager
import android.widget.TextView
import android.widget.Toast
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.journeyapps.barcodescanner.CaptureActivity
import com.journeyapps.barcodescanner.DecoratedBarcodeView

/**
 * 自定义扫码页：沿用 zxing 解码/结果回传，只替换视觉层。
 * 固定竖屏，避免 Camera 预览随系统旋转。
 */
class QrScanActivity : CaptureActivity() {

    private lateinit var scannerView: DecoratedBarcodeView
    private lateinit var overlay: ScanOverlayView
    private lateinit var torchButton: TextView
    private var torchOn = false

    override fun onCreate(savedInstanceState: Bundle?) {
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).hide(
            WindowInsetsCompat.Type.systemBars()
        )

        overlay = findViewById(R.id.qrScanOverlay)
        overlay.start()
        torchButton = findViewById(R.id.qrScanTorch)
        findViewById<View>(R.id.qrScanClose).setOnClickListener { finish() }
        torchButton.setOnClickListener { toggleTorch() }
    }

    override fun initializeContent(): DecoratedBarcodeView {
        setContentView(R.layout.qr_scan_activity)
        val view = findViewById<DecoratedBarcodeView>(R.id.zxing_barcode_scanner)
        // 隐藏 zxing 自带的取景框和提示，改用自定义 ScanOverlayView。
        view.getViewFinder().visibility = View.GONE
        view.getStatusView()?.visibility = View.GONE
        scannerView = view
        return view
    }

    private fun toggleTorch() {
        val turningOn = !torchOn
        try {
            if (turningOn) scannerView.setTorchOn() else scannerView.setTorchOff()
        } catch (e: Exception) {
            // Devices without a flash (or with the camera/torch held by another app)
            // can throw here. Never let it escape the click listener: roll back to
            // the "off" state, keep the button consistent and disable it.
            Log.w("QrScanActivity", "toggleTorch failed: ${e.message}")
            torchOn = false
            torchButton.text = "☼"
            torchButton.contentDescription = getString(R.string.qr_scan_torch)
            torchButton.isEnabled = false
            Toast.makeText(this, "手电筒不可用", Toast.LENGTH_SHORT).show()
            return
        }
        torchOn = turningOn
        torchButton.text = if (torchOn) "☀" else "☼"
        torchButton.contentDescription = getString(
            if (torchOn) R.string.qr_scan_torch_off else R.string.qr_scan_torch
        )
    }

    override fun onResume() {
        super.onResume()
        if (::overlay.isInitialized) overlay.start()
    }

    override fun onPause() {
        if (::overlay.isInitialized) overlay.stop()
        super.onPause()
    }

    override fun onDestroy() {
        if (::overlay.isInitialized) overlay.stop()
        super.onDestroy()
    }
}
