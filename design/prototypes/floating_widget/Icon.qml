import QtQuick

Canvas {
    id: icon

    property string name: "orbit"
    property color color: "#8FA29A"
    property real strokeWidth: 1.7

    antialiasing: true
    onColorChanged: requestPaint()
    onNameChanged: requestPaint()
    onWidthChanged: requestPaint()
    onHeightChanged: requestPaint()

    onPaint: {
        const ctx = getContext("2d")
        ctx.clearRect(0, 0, width, height)
        ctx.strokeStyle = color
        ctx.fillStyle = color
        ctx.lineWidth = strokeWidth
        ctx.lineCap = "round"
        ctx.lineJoin = "round"
        ctx.beginPath()

        if (name === "orbit") {
            ctx.arc(12, 12, 7.4, 0, Math.PI * 2)
            ctx.stroke()
            ctx.beginPath()
            ctx.ellipse(12, 12, 10.2, 4.2, -0.58, 0, Math.PI * 2)
            ctx.stroke()
            ctx.beginPath()
            ctx.arc(12, 12, 1.55, 0, Math.PI * 2)
            ctx.fill()
        } else if (name === "folder") {
            ctx.moveTo(3, 6)
            ctx.lineTo(9, 6)
            ctx.lineTo(11, 8.5)
            ctx.lineTo(21, 8.5)
            ctx.lineTo(21, 18.5)
            ctx.lineTo(3, 18.5)
            ctx.closePath()
            ctx.moveTo(3.5, 10.5)
            ctx.lineTo(20.5, 10.5)
            ctx.stroke()
        } else if (name === "search") {
            ctx.arc(10.3, 10.3, 6.2, 0, Math.PI * 2)
            ctx.moveTo(14.8, 14.8)
            ctx.lineTo(20.5, 20.5)
            ctx.stroke()
        } else if (name === "clock") {
            ctx.arc(12, 12, 8.4, 0, Math.PI * 2)
            ctx.moveTo(12, 7)
            ctx.lineTo(12, 12)
            ctx.lineTo(15.3, 14)
            ctx.stroke()
        } else if (name === "activity") {
            ctx.moveTo(3, 13)
            ctx.lineTo(7, 13)
            ctx.lineTo(9.5, 7)
            ctx.lineTo(13.2, 18)
            ctx.lineTo(16.1, 10)
            ctx.lineTo(18, 13)
            ctx.lineTo(21, 13)
            ctx.stroke()
        } else if (name === "chevron-down") {
            ctx.moveTo(6, 9)
            ctx.lineTo(12, 15)
            ctx.lineTo(18, 9)
            ctx.stroke()
        } else if (name === "chevron-up") {
            ctx.moveTo(6, 15)
            ctx.lineTo(12, 9)
            ctx.lineTo(18, 15)
            ctx.stroke()
        } else if (name === "arrow") {
            ctx.moveTo(6, 18)
            ctx.lineTo(18, 6)
            ctx.moveTo(8, 6)
            ctx.lineTo(18, 6)
            ctx.lineTo(18, 16)
            ctx.stroke()
        } else if (name === "close") {
            ctx.moveTo(7, 7)
            ctx.lineTo(17, 17)
            ctx.moveTo(17, 7)
            ctx.lineTo(7, 17)
            ctx.stroke()
        }
    }
}
