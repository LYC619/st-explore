package com.ste.explorer;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;
import com.ste.explorer.cloud.CloudTavernPlugin;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(CloudTavernPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
