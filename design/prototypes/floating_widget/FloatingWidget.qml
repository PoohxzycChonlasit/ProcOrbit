import QtQuick
import QtQuick.Controls
import QtQuick.Controls.Basic
import QtQuick.Layouts
import QtQuick.Window

Window {
    id: root

    property bool expanded: false
    property bool reducedMotion: false
    property string query: ""
    property string originExpandedId: ""
    property var demoWorkspaces: [
        {
            id: "procorbit",
            name: "ProcOrbit",
            folder: "C:/Workspaces/ProcOrbit",
            processCount: 3,
            runtime: "02h 14m",
            processes: "python.exe  ·  node.exe",
            launch: "Windows Terminal → python.exe",
            source: "C:/Workspaces/ProcOrbit/app/main.py",
            category: "DEVELOPMENT"
        },
        {
            id: "starlight",
            name: "Starlight API",
            folder: "C:/Workspaces/Starlight",
            processCount: 2,
            runtime: "00h 38m",
            processes: "python.exe  ·  uvicorn.exe",
            launch: "VS Code task → uvicorn.exe",
            source: "C:/Workspaces/Starlight/server.py",
            category: "DEVELOPMENT"
        },
        {
            id: "orbit-notes",
            name: "Orbit Notes",
            folder: "C:/Workspaces/OrbitNotes",
            processCount: 1,
            runtime: "00h 12m",
            processes: "node.exe",
            launch: "Windows Terminal → npm run dev",
            source: "C:/Workspaces/OrbitNotes/package.json",
            category: "JAVASCRIPT"
        }
    ]
    readonly property var filteredWorkspaces: {
        const q = query.trim().toLowerCase()
        if (!q)
            return demoWorkspaces
        return demoWorkspaces.filter(function (item) {
            return (item.name + " " + item.folder + " " + item.processes + " " + item.launch + " " + item.source)
                    .toLowerCase().indexOf(q) !== -1
        })
    }
    readonly property int filteredProcessCount: {
        let count = 0
        for (let i = 0; i < filteredWorkspaces.length; ++i)
            count += filteredWorkspaces[i].processCount
        return count
    }

    objectName: "floatingWidgetWindow"
    title: "ProcOrbit Floating Widget — Design Preview"
    color: "transparent"
    flags: Qt.Tool | Qt.FramelessWindowHint | Qt.WindowStaysOnTopHint
    width: expanded ? 548 : 414
    height: expanded ? 610 : 196
    minimumWidth: expanded ? 520 : 400
    minimumHeight: expanded ? 600 : 184
    maximumWidth: expanded ? 548 : 414
    maximumHeight: expanded ? 610 : 196
    visible: true

    Behavior on width {
        enabled: !root.reducedMotion
        NumberAnimation { duration: 220; easing.type: Easing.OutCubic }
    }
    Behavior on height {
        enabled: !root.reducedMotion
        NumberAnimation { duration: 240; easing.type: Easing.OutCubic }
    }

    function toggleExpanded() {
        expanded = !expanded
        if (expanded)
            searchField.forceActiveFocus()
    }

    function toggleReducedMotion() {
        reducedMotion = !reducedMotion
    }

    Shortcut {
        sequence: "Ctrl+Shift+M"
        context: Qt.ApplicationShortcut
        onActivated: root.toggleReducedMotion()
    }
    Shortcut {
        sequence: "Escape"
        context: Qt.ApplicationShortcut
        onActivated: {
            if (searchField.text.length > 0) {
                searchField.clear()
            } else if (root.expanded) {
                root.expanded = false
            } else {
                root.close()
            }
        }
    }

    Rectangle {
        anchors.fill: parent
        anchors.margins: 5
        radius: 23
        color: "#111715"
        border.color: "#2A3932"
        border.width: 1

        Rectangle {
            anchors.top: parent.top
            anchors.left: parent.left
            anchors.right: parent.right
            anchors.leftMargin: 28
            anchors.rightMargin: 28
            height: 1
            radius: 1
            color: "#294C3D"
            opacity: 0.75
        }

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: 19
            spacing: 0

            RowLayout {
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                Layout.maximumWidth: parent.width
                spacing: 11

                Rectangle {
                    Layout.preferredWidth: 34
                    Layout.preferredHeight: 34
                    radius: 11
                    color: "#17271F"
                    border.color: "#284A38"
                    Icon { anchors.centerIn: parent; width: 22; height: 22; name: "orbit"; color: "#54E0A6"; strokeWidth: 1.55 }
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    Layout.maximumWidth: parent.width
                    spacing: 2
                    Text {
                        text: "ProcOrbit"
                        color: "#F1F5F2"
                        font.family: "Segoe UI"
                        font.pixelSize: 15
                        font.weight: Font.DemiBold
                    }
                    Text {
                        text: "FLOATING QUICK WIDGET  ·  DESIGN PREVIEW"
                        Layout.fillWidth: true
                        Layout.minimumWidth: 0
                        elide: Text.ElideRight
                        color: "#82928A"
                        font.family: "Segoe UI"
                        font.pixelSize: 8
                        font.letterSpacing: 0.85
                    }
                }

                Rectangle {
                    Layout.preferredWidth: 8
                    Layout.preferredHeight: 8
                    radius: 4
                    color: "#41D99A"
                }

                ToolButton {
                    id: expandButton
                    objectName: "expandButton"
                    Accessible.name: root.expanded ? "Collapse widget" : "Expand widget"
                    Accessible.description: "Show or hide running workspace details"
                    Layout.preferredWidth: 34
                    Layout.preferredHeight: 34
                    onClicked: root.toggleExpanded()
                    background: Rectangle {
                        radius: 11
                        color: expandButton.hovered || expandButton.activeFocus ? "#20352A" : "transparent"
                        border.color: expandButton.hovered || expandButton.activeFocus ? "#3C7256" : "transparent"
                        Behavior on color { enabled: !root.reducedMotion; ColorAnimation { duration: 120 } }
                    }
                    contentItem: Icon {
                        width: 19
                        height: 19
                        name: root.expanded ? "chevron-up" : "chevron-down"
                        color: expandButton.hovered ? "#8EF0C0" : "#A6B4AC"
                    }
                }
            }

            Rectangle {
                Layout.fillWidth: true
                Layout.topMargin: 15
                Layout.bottomMargin: 13
                height: 1
                color: "#27332D"
                opacity: 0.8
            }

            Item {
                Layout.fillWidth: true
                Layout.fillHeight: true
                Layout.preferredWidth: parent.width
                Layout.minimumWidth: parent.width
                Layout.maximumWidth: parent.width
                clip: true

                Loader {
                id: compactContent
                objectName: "compactContent"
                anchors.top: parent.top
                anchors.left: parent.left
                anchors.right: parent.right
                visible: !root.expanded
                active: !root.expanded
                sourceComponent: compactComponent
                }

                Component {
                id: compactComponent
                ColumnLayout {
                    width: compactContent.width
                    spacing: 10

                    RowLayout {
                        id: compactSummary
                        objectName: "compactSummary"
                        Layout.fillWidth: true
                        spacing: 9

                        Rectangle {
                            Layout.fillWidth: true
                            Layout.preferredHeight: 59
                            radius: 13
                            color: "#171F1B"
                            border.color: "#27342D"
                            RowLayout {
                                anchors.fill: parent
                                anchors.leftMargin: 13
                                anchors.rightMargin: 13
                                spacing: 10
                                ColumnLayout {
                                    Layout.fillWidth: true
                                    spacing: 2
                                    Text { text: "RUNNING WORKSPACES"; color: "#87968E"; font.pixelSize: 8; font.family: "Segoe UI"; font.letterSpacing: 0.7 }
                                    Text { text: "3"; color: "#EFF5F0"; font.pixelSize: 20; font.family: "Segoe UI"; font.weight: Font.DemiBold }
                                }
                                Rectangle { width: 1; height: 31; color: "#2A3931" }
                                ColumnLayout {
                                    Layout.fillWidth: true
                                    spacing: 2
                                    Text { text: "PROCESSES"; color: "#87968E"; font.pixelSize: 8; font.family: "Segoe UI"; font.letterSpacing: 0.7 }
                                    Text { text: "6"; color: "#EFF5F0"; font.pixelSize: 20; font.family: "Segoe UI"; font.weight: Font.DemiBold }
                                }
                                Rectangle { width: 1; height: 31; color: "#2A3931" }
                                ColumnLayout {
                                    Layout.fillWidth: true
                                    spacing: 2
                                    Text { text: "LONGEST SESSION"; color: "#87968E"; font.pixelSize: 8; font.family: "Segoe UI"; font.letterSpacing: 0.55 }
                                    Text { text: "02h 14m"; color: "#A6F0CB"; font.pixelSize: 13; font.family: "Consolas"; font.weight: Font.Medium }
                                }
                            }
                        }
                    }

                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 7
                        Icon { width: 15; height: 15; name: "folder"; color: "#50D99F"; strokeWidth: 1.6 }
                        Text { text: "C:/Workspaces/ProcOrbit"; color: "#B7C2BC"; font.pixelSize: 10; font.family: "Consolas"; Layout.fillWidth: true; elide: Text.ElideMiddle }
                        Text { text: "3 processes"; color: "#82928A"; font.pixelSize: 9; font.family: "Segoe UI" }
                        Text { text: "SYNTHETIC"; color: "#77BC99"; font.pixelSize: 8; font.family: "Segoe UI"; font.letterSpacing: 0.7 }
                    }
                }
                }

                ColumnLayout {
                id: expandedContent
                objectName: "expandedContent"
                anchors.fill: parent
                spacing: 11
                opacity: root.expanded ? 1 : 0
                visible: opacity > 0.01
                enabled: root.expanded
                Behavior on opacity { enabled: !root.reducedMotion; NumberAnimation { duration: 160; easing.type: Easing.OutCubic } }

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 8
                    Rectangle {
                        Layout.fillWidth: true
                        Layout.preferredHeight: 39
                        radius: 11
                        color: "#171F1B"
                        border.color: searchField.activeFocus ? "#4EAD7D" : "#2A3831"
                        Behavior on border.color { enabled: !root.reducedMotion; ColorAnimation { duration: 100 } }
                        RowLayout {
                            anchors.fill: parent
                            anchors.leftMargin: 11
                            anchors.rightMargin: 9
                            spacing: 8
                            Icon { width: 17; height: 17; name: "search"; color: "#81958B" }
                            TextField {
                                id: searchField
                                objectName: "searchField"
                                Accessible.name: "Search running workspaces"
                                Accessible.description: "Search by workspace, folder, process name, or launch origin"
                                Layout.fillWidth: true
                                placeholderText: "Search workspaces, folders, or processes"
                                color: "#ECF2EE"
                                placeholderTextColor: "#77877F"
                                font.family: "Segoe UI"
                                font.pixelSize: 11
                                selectByMouse: true
                                background: Item {}
                                onTextChanged: root.query = text
                            }
                            Text {
                                text: "ESC"
                                color: "#718078"
                                font.pixelSize: 8
                                font.family: "Consolas"
                                visible: searchField.text.length > 0
                            }
                        }
                    }
                    Rectangle {
                        Layout.preferredWidth: 58
                        Layout.preferredHeight: 39
                        radius: 11
                        color: "#1C2B22"
                        border.color: "#2D4D3A"
                        RowLayout {
                            anchors.centerIn: parent
                            spacing: 5
                            Rectangle { width: 6; height: 6; radius: 3; color: "#53D99E" }
                            Text { text: root.filteredProcessCount + " active"; color: "#A7EBC7"; font.pixelSize: 9; font.family: "Segoe UI" }
                        }
                    }
                }

                RowLayout {
                    Layout.fillWidth: true
                    Layout.topMargin: 1
                    Text { text: "RUNNING WORKSPACES"; color: "#92A198"; font.pixelSize: 9; font.family: "Segoe UI"; font.weight: Font.DemiBold; font.letterSpacing: 0.9 }
                    Item { Layout.fillWidth: true }
                    Text { text: root.filteredWorkspaces.length + " folders"; color: "#718078"; font.pixelSize: 9; font.family: "Segoe UI" }
                }

                ColumnLayout {
                    id: workspaceList
                    objectName: "workspaceList"
                    Layout.fillWidth: true
                    Layout.preferredHeight: {
                        const count = root.filteredWorkspaces.length
                        if (count === 0)
                            return 44
                        const hasExpandedOrigin = root.filteredWorkspaces.some(
                                    function (item) { return item.id === root.originExpandedId })
                        return count * 78 + Math.max(0, count - 1) * spacing
                                + (hasExpandedOrigin ? 45 : 0)
                    }
                    spacing: 7

                    Repeater {
                        model: root.filteredWorkspaces
                        delegate: Rectangle {
                            id: workspaceCard
                            objectName: "workspace_" + modelData.id
                            Layout.fillWidth: true
                            Layout.preferredHeight: root.originExpandedId === modelData.id ? 123 : 78
                            radius: 13
                            color: inspectButton.hovered ? "#1A241F" : "#171F1B"
                            border.color: inspectButton.hovered ? "#385944" : "#27342D"
                            Behavior on color { enabled: !root.reducedMotion; ColorAnimation { duration: 110 } }
                            Behavior on border.color { enabled: !root.reducedMotion; ColorAnimation { duration: 110 } }
                            Behavior on Layout.preferredHeight { enabled: !root.reducedMotion; NumberAnimation { duration: 150; easing.type: Easing.OutCubic } }

                            ColumnLayout {
                                anchors.fill: parent
                                anchors.leftMargin: 12
                                anchors.rightMargin: 11
                                anchors.topMargin: 9
                                anchors.bottomMargin: 8
                                spacing: 4

                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 8
                                    Icon { width: 17; height: 17; name: "folder"; color: "#56DFA3" }
                                    Text { text: modelData.name; color: "#E9F0EB"; font.pixelSize: 11; font.family: "Segoe UI"; font.weight: Font.DemiBold }
                                    Rectangle {
                                        radius: 6
                                        color: "#1E3026"
                                        border.color: "#2C4A37"
                                        Layout.preferredWidth: 87
                                        Layout.preferredHeight: 18
                                        Text { anchors.centerIn: parent; text: modelData.category; color: "#9DDCB9"; font.pixelSize: 8; font.family: "Segoe UI"; font.letterSpacing: 0.5 }
                                    }
                                    Item { Layout.fillWidth: true }
                                    Text { text: modelData.processCount + " processes"; color: "#A8B5AD"; font.pixelSize: 9; font.family: "Segoe UI" }
                                    ToolButton {
                                        id: inspectButton
                                        objectName: "inspect_" + modelData.id
                                        Accessible.name: "Inspect origin for " + modelData.name
                                        Accessible.description: "Show the synthetic folder and launch origin"
                                        Layout.preferredWidth: 25
                                        Layout.preferredHeight: 25
                                        onClicked: root.originExpandedId = root.originExpandedId === modelData.id ? "" : modelData.id
                                        background: Rectangle {
                                            radius: 8
                                            color: inspectButton.hovered || inspectButton.activeFocus ? "#26382D" : "transparent"
                                            border.color: inspectButton.hovered || inspectButton.activeFocus ? "#3D654B" : "transparent"
                                        }
                                        contentItem: Icon { width: 16; height: 16; name: "arrow"; color: inspectButton.hovered || inspectButton.activeFocus ? "#89E6B6" : "#8B9D93" }
                                    }
                                }

                                Text {
                                    Layout.fillWidth: true
                                    text: modelData.folder
                                    color: "#829188"
                                    font.pixelSize: 9
                                    font.family: "Consolas"
                                    elide: Text.ElideMiddle
                                }

                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 7
                                    Text { text: modelData.processes; color: "#B7C2BB"; font.pixelSize: 9; font.family: "Segoe UI"; Layout.fillWidth: true; elide: Text.ElideRight }
                                    Icon { width: 13; height: 13; name: "clock"; color: "#819087" }
                                    Text { text: modelData.runtime; color: "#C2D1C7"; font.pixelSize: 9; font.family: "Consolas" }
                                }

                                Rectangle {
                                    Layout.fillWidth: true
                                    Layout.preferredHeight: 35
                                    visible: root.originExpandedId === modelData.id
                                    radius: 8
                                    color: "#111815"
                                    border.color: "#28382F"
                                    RowLayout {
                                        anchors.fill: parent
                                        anchors.leftMargin: 9
                                        anchors.rightMargin: 8
                                        spacing: 7
                                        Icon { width: 14; height: 14; name: "arrow"; color: "#52D99D" }
                                        ColumnLayout {
                                            Layout.fillWidth: true
                                            spacing: 1
                                            Text { text: "ORIGIN  ·  SYNTHETIC"; color: "#88B69B"; font.pixelSize: 8; font.family: "Segoe UI"; font.letterSpacing: 0.7 }
                                            Text { text: modelData.launch + "  ·  " + modelData.source; color: "#A8B5AD"; font.pixelSize: 8; font.family: "Consolas"; elide: Text.ElideMiddle; Layout.fillWidth: true }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    Text {
                        objectName: "emptySearchState"
                        visible: root.filteredWorkspaces.length === 0
                        Layout.fillWidth: true
                        Layout.fillHeight: true
                        text: "No matching workspace\nTry a folder, process, or launch source."
                        color: "#89978F"
                        font.pixelSize: 11
                        font.family: "Segoe UI"
                        horizontalAlignment: Text.AlignHCenter
                        verticalAlignment: Text.AlignVCenter
                    }
                }

                Rectangle {
                    Layout.fillWidth: true
                    Layout.preferredHeight: 65
                    radius: 12
                    color: "#171E1A"
                    border.color: "#28352E"
                    RowLayout {
                        anchors.fill: parent
                        anchors.leftMargin: 12
                        anchors.rightMargin: 12
                        spacing: 10
                        Rectangle {
                            width: 30; height: 30; radius: 10
                            color: "#202D24"
                            Icon { anchors.centerIn: parent; width: 17; height: 17; name: "activity"; color: "#62D9A2" }
                        }
                        ColumnLayout {
                            Layout.fillWidth: true
                            spacing: 3
                            Text { text: "RECENT ACTIVITY  ·  SYNTHETIC"; color: "#84958B"; font.pixelSize: 8; font.family: "Segoe UI"; font.letterSpacing: 0.55 }
                            Text { text: "Orbit Notes session ended  ·  18m ago"; color: "#CFD8D2"; font.pixelSize: 10; font.family: "Segoe UI"; elide: Text.ElideRight }
                        }
                        Text { text: "HISTORY"; color: "#81D8A7"; font.pixelSize: 8; font.family: "Segoe UI"; font.weight: Font.DemiBold; font.letterSpacing: 0.4 }
                    }
                }

                RowLayout {
                    Layout.fillWidth: true
                    Layout.topMargin: 1
                    Text { text: "Ctrl+Shift+M  ·  Reduced motion"; color: "#748179"; font.pixelSize: 8; font.family: "Segoe UI" }
                    Item { Layout.fillWidth: true }
                    Text { objectName: "motionState"; text: root.reducedMotion ? "MOTION OFF" : "MOTION ON"; color: root.reducedMotion ? "#B4C3B9" : "#77BD94"; font.pixelSize: 8; font.family: "Segoe UI"; font.weight: Font.DemiBold; font.letterSpacing: 0.5 }
                }
                }
            }
        }
    }
}
